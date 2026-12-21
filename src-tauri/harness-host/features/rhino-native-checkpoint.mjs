import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const CHECKPOINT_PREFIX = 'DRAWER_RHINO_CHECKPOINT_V1 ';
// Reuse the fixed Python enumerator without running the expensive geometry probe.
export const snapshotProgram = readFileSync(new URL('./rhino-document-snapshot.py', import.meta.url), 'utf8');
const inventoryEnd = snapshotProgram.indexOf('\n_ID_DOC_SNAPSHOT_MARKER=');
if (inventoryEnd < 0) throw new Error('Incomplete Rhino inventory program.');
const inventoryProgram = snapshotProgram.slice(0, inventoryEnd);

export const IDENTITY_SCRIPT = `${inventoryProgram}
import json
from System.Diagnostics import Process
process_token=str(Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks)
print("DRAWER_RHINO_IDENTITY_V1 " + json.dumps({
    "pid": int(Process.GetCurrentProcess().Id), "processStartTimeUtcTicks": process_token, "processToken": process_token,
    "documentId": int(__rhino_doc__.RuntimeSerialNumber), "objectCount": int(_id_doc_count(__rhino_doc__)),
    "documentName": str(__rhino_doc__.Name or ""), "documentPath": str(__rhino_doc__.Path or ""),
    "documentModified": bool(__rhino_doc__.Modified)}))`;

// Native chooses the working directory. No model argument is interpolated here.
export function checkpointScript(directory, suffix, binding) {
  const target = join(directory, 'working.3dm');
  // The account- and conversation-scoped directory can already occupy 230
  // characters. Keep Rhino's temporary file beside the destination for an
  // atomic replacement, without passing a 275-character path to Write3dmFile.
  const temporary = join(directory, `~${suffix.slice(0, 12)}.3dm`);
  return `import json, os, hashlib, math
from Rhino.FileIO import File3dm, FileWriteOptions
from Rhino.Geometry import GeometryBase, Brep, VolumeMassProperties
from System.Diagnostics import Process
doc = __rhino_doc__
# Recheck inside the save operation. The active document can change between
# the previous MCP inspection and execution on Rhino's UI thread.
process = Process.GetCurrentProcess()
pid = int(process.Id)
process_token = str(process.StartTime.ToUniversalTime().Ticks)
document_id = int(doc.RuntimeSerialNumber)
if pid != ${JSON.stringify(binding.pid)} or process_token != ${JSON.stringify(binding.processToken)} or document_id != ${JSON.stringify(binding.documentId)}:
    raise RuntimeError('The Rhino process or document identity changed before checkpointing.')
${inventoryProgram}
source_path = str(doc.Path or '')
source_modified = bool(doc.Modified)
target = ${JSON.stringify(target)}
temporary = ${JSON.stringify(temporary)}
if os.path.lexists(temporary):
    raise RuntimeError('Another checkpoint already occupies this temporary filename.')
archive = None
# Saving a 3DM can compact layer and material tables after edits. Index
# equality is neither necessary nor sufficient to identify the same entry.
def same_component(source, saved, old, new, allow_unassigned=False):
    if old < 0 or new < 0:
        return allow_unassigned and old == new
    try:
        first, second = source[old], saved[new]
        return (first is not None and second is not None and first.Id == second.Id
                and str(first.Id) not in ('', 'None', '00000000-0000-0000-0000-000000000000'))
    except (IndexError, KeyError):
        return False
try:
    options = FileWriteOptions()
    options.FileVersion = 8
    options.SuppressDialogBoxes = True
    options.WriteUserData = True
    options.UpdateDocumentPath = False
    options.WriteSelectedObjectsOnly = False
    options.WriteGeometryOnly = False
    options.SuppressAllInput = True
    originals = list(_id_doc_objects(doc))
    original_ids = {str(item.Id) for item in originals}
    if len(original_ids) != len(originals) or len(originals) != _id_doc_count(doc):
        raise RuntimeError('The model object inventory is incomplete or contains duplicate IDs.')
    if not doc.Write3dmFile(temporary, options):
        raise RuntimeError('The independent Rhino checkpoint could not be written.')
    archive = File3dm.Read(temporary)
    if archive is None:
        raise RuntimeError('The independent checkpoint could not be read back.')
    restored = list(archive.Objects)
    units = str(doc.ModelUnitSystem)
    if str(archive.Settings.ModelUnitSystem) != units:
        raise RuntimeError('Checkpoint units changed during readback.')
    by_id = {str(item.Attributes.ObjectId): item for item in restored}
    if len(by_id) != len(restored):
        raise RuntimeError('Duplicate checkpoint object IDs during readback.')
    if original_ids != by_id.keys():
        raise RuntimeError('Checkpoint object IDs changed during readback (expected %d, found %d, missing %d, extra %d).' %
                           (len(originals), len(restored), len(original_ids - by_id.keys()), len(by_id.keys() - original_ids)))
    inventory = []
    for original in originals:
        object_id = str(original.Id)
        loaded = by_id[object_id]
        before, geometry = original.Geometry, loaded.Geometry
        if str(before.GetType().FullName) != str(geometry.GetType().FullName):
            raise RuntimeError('A checkpoint geometry type changed during readback.')
        equal = GeometryBase.GeometryEquals(before, geometry)
        if not equal and isinstance(before, Brep) and isinstance(geometry, Brep):
            equal = before.IsDuplicate(geometry, 0.000000001)
        if not equal:
            raise RuntimeError('Native checkpoint geometry differs from the bound document.')
        a, b = original.Attributes, loaded.Attributes
        if a.Name != b.Name:
            raise RuntimeError('Checkpoint object attributes changed during readback (name).')
        if not same_component(doc.Layers, archive.Layers, a.LayerIndex, b.LayerIndex):
            raise RuntimeError('Checkpoint object attributes changed during readback (layer).')
        if a.MaterialSource != b.MaterialSource or not same_component(doc.Materials, archive.Materials, a.MaterialIndex, b.MaterialIndex, True):
            raise RuntimeError('Checkpoint object attributes changed during readback (material).')
        box = geometry.GetBoundingBox(True)
        bounds = None
        if box.IsValid:
            bounds = {'min': [box.Min.X, box.Min.Y, box.Min.Z], 'max': [box.Max.X, box.Max.Y, box.Max.Z]}
        closed = bool(geometry.IsSolid) if isinstance(geometry, Brep) else None
        volume, reason = None, 'not_closed_brep' if isinstance(geometry, Brep) else 'not_brep'
        if closed:
            mass = VolumeMassProperties.Compute(geometry)
            if mass is None:
                reason = 'compute_failed'
            else:
                try:
                    if math.isfinite(mass.Volume):
                        volume, reason = float(mass.Volume), None
                    else:
                        reason = 'non_finite'
                finally:
                    mass.Dispose()
        inventory.append({'id': object_id, 'type': str(geometry.GetType().Name), 'name': a.Name or '',
            'valid': bool(geometry.IsValid), 'closed': closed, 'bounds': bounds,
            'min': bounds['min'] if bounds else None, 'max': bounds['max'] if bounds else None,
            'volume': volume, 'volumeUnavailableReason': reason})
    archive.Dispose()
    archive = None
    if str(doc.Path or '') != source_path:
        raise RuntimeError('The checkpoint changed the source document path despite copy-only options.')
    doc.Modified = source_modified
    # Hash the validated copy before publishing. Count the bytes fed to the
    # digest on the same handle, never a second lookup of the working path.
    sha = hashlib.sha256()
    byte_count = 0
    with open(temporary, 'rb') as stream:
        initial = os.fstat(stream.fileno())
        while True:
            chunk = stream.read(1048576)
            if not chunk:
                break
            byte_count += len(chunk)
            if byte_count > initial.st_size:
                raise RuntimeError('Checkpoint file changed during hashing.')
            sha.update(chunk)
        final = os.fstat(stream.fileno())
        if byte_count != initial.st_size or byte_count != final.st_size or initial.st_mtime_ns != final.st_mtime_ns:
            raise RuntimeError('Checkpoint file changed during hashing.')
    os.replace(temporary, target)
    facts = {'files': [{'id': sha.hexdigest(), 'name': 'working.3dm', 'path': target, 'format': '3dm',
        'mimeType': 'model/vnd.rhino', 'size': byte_count}],
        'readback': {'verified': True, 'objectCount': len(restored), 'units': units, 'objects': inventory},
        'sourceState': {'pid': pid, 'processToken': process_token, 'documentId': document_id,
            'pathBefore': source_path, 'pathAfter': str(doc.Path or ''),
            'modifiedBefore': source_modified, 'modifiedAfter': bool(doc.Modified),
            'pathPreserved': str(doc.Path or '') == source_path, 'modifiedPreserved': bool(doc.Modified) == source_modified}}
    print('${CHECKPOINT_PREFIX}' + json.dumps(facts, allow_nan=False))
finally:
    if bool(doc.Modified) != source_modified:
        doc.Modified = source_modified
    if archive is not None:
        archive.Dispose()
    if os.path.exists(temporary):
        os.remove(temporary)
`;
}
