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
def _id_model_settings(doc):
    # Some routers omit these from get_context. Never switch to ActiveDoc
    # or let an unavailable optional property invalidate document binding.
    try:
        absolute = float(doc.ModelAbsoluteTolerance)
        angle = float(doc.ModelAngleToleranceRadians)
        if all(_id_doc_math.isfinite(x) and x > 0 for x in (absolute, angle)):
            return {"units": str(doc.ModelUnitSystem), "absoluteTolerance": absolute,
                    "angleToleranceRadians": angle}
    except Exception:
        pass
    return None
process_token=str(Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks)
print("DRAWER_RHINO_IDENTITY_V1 " + json.dumps({
    "pid": int(Process.GetCurrentProcess().Id), "processStartTimeUtcTicks": process_token, "processToken": process_token,
    "documentId": int(__rhino_doc__.RuntimeSerialNumber), "objectCount": int(_id_doc_count(__rhino_doc__)),
    "documentName": str(__rhino_doc__.Name or ""), "documentPath": str(__rhino_doc__.Path or ""),
    "modelSettings": _id_model_settings(__rhino_doc__),
    "documentModified": bool(__rhino_doc__.Modified)}))`;

// Native chooses the path. Only the read-only verifier can target a delivery.
function checkpointPrelude(target, binding) {
  return `import json, os, hashlib, math, stat
from Rhino.FileIO import File3dm
from Rhino.Geometry import GeometryBase, Brep, SubD, VolumeMassProperties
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
originals = list(_id_doc_objects(doc))
original_ids = {str(item.Id) for item in originals}
if len(original_ids) != len(originals) or len(originals) != _id_doc_count(doc):
    raise RuntimeError('The model object inventory is incomplete or contains duplicate IDs.')
units = str(doc.ModelUnitSystem)
# Read through the same file handle used to measure the file. A cached
# directory entry (or a filesystem allocation size) is not a byte count.
def checkpoint_signature(path):
    sha = hashlib.sha256()
    byte_count = 0
    with open(path, 'rb') as stream:
        initial = os.fstat(stream.fileno())
        if not stat.S_ISREG(initial.st_mode) or initial.st_nlink != 1 or initial.st_size <= 0:
            raise RuntimeError('The checkpoint must be a nonempty regular file.')
        while True:
            chunk = stream.read(1048576)
            if not chunk:
                break
            byte_count += len(chunk)
            if byte_count > initial.st_size:
                raise RuntimeError('Checkpoint file changed during hashing.')
            sha.update(chunk)
        final = os.fstat(stream.fileno())
        if (byte_count != initial.st_size or byte_count != final.st_size
                or initial.st_mtime_ns != final.st_mtime_ns or final.st_nlink != 1
                or not os.path.samestat(final, os.lstat(path))):
            raise RuntimeError('Checkpoint file changed during hashing.')
    return (byte_count, sha.hexdigest(), final.st_dev, final.st_ino)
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
def same_serialized_brep(before, restored):
    # A live boolean Brep can carry runtime caches that a File3dm Brep
    # does not. Compare both on equal terms, with no coordinate tolerance.
    # CRC is only a fast rejection. Require identical canonical geometry
    # bytes AND the native comparison. Never replace either document object.
    if not before.IsValid or not restored.IsValid or before.IsSolid != restored.IsSolid:
        return False
    if before.DataCRC(0) != restored.DataCRC(0):
        return False
    from Rhino.FileIO import SerializationOptions
    from Rhino.Runtime import CommonObject
    options = SerializationOptions()
    options.Version = 8
    options.WriteUserData = False
    copies = []
    try:
        for source in (before, restored):
            item = CommonObject.FromJSON(source.ToJSON(options))
            if item is None:
                return False
            copies.append(item)
            if (not isinstance(item, Brep) or not item.IsValid or item.IsSolid != source.IsSolid
                    or item.DataCRC(0) != source.DataCRC(0)):
                return False
        first, second = copies
        return (GeometryBase.GeometryEquals(first, second)
                and first.ToJSON(options) == second.ToJSON(options))
    except Exception:
        return False
    finally:
        for item in copies:
            item.Dispose()
def verified_inventory(archive):
    restored = list(archive.Objects)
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
            equal = before.IsDuplicate(geometry, 0.000000001) or same_serialized_brep(before, geometry)
        if not equal:
            raise RuntimeError('Native checkpoint geometry differs from the bound document. Object #%d (%s).' %
                               (len(inventory) + 1, str(geometry.GetType().Name)))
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
        if isinstance(geometry, Brep):
            from Rhino.Geometry import EdgeAdjacency
            inventory[-1]['topology'] = {
                'faceCount': int(geometry.Faces.Count),
                'nakedEdgeCount': sum(1 for edge in geometry.Edges if edge.Valence == EdgeAdjacency.Naked),
                'solidOrientation': str(geometry.SolidOrientation)}
        elif isinstance(geometry, SubD):
            # Read the saved control net directly. Never convert the user's
            # editable object to a Brep or count render-mesh vertices.
            inventory[-1]['controlNet'] = {
                'vertexCount': int(geometry.Vertices.Count), 'edgeCount': int(geometry.Edges.Count),
                'faceCount': int(geometry.Faces.Count), 'isSolid': bool(geometry.IsSolid)}
    return inventory
def read_verified_checkpoint(path, expected=None):
    signature = checkpoint_signature(path)
    if expected is not None and signature != expected:
        raise RuntimeError('Checkpoint file changed during publication.')
    archive = File3dm.Read(path)
    if archive is None:
        raise RuntimeError('The independent checkpoint could not be read back.')
    try:
        inventory = verified_inventory(archive)
    finally:
        archive.Dispose()
    if checkpoint_signature(path) != signature:
        raise RuntimeError('Checkpoint file changed during native readback.')
    return signature, inventory
def checkpoint_receipt(published, inventory):
    if (int(doc.RuntimeSerialNumber) != document_id or str(doc.ModelUnitSystem) != units
            or str(doc.Path or '') != source_path or bool(doc.Modified) != source_modified
            or _id_doc_count(doc) != len(originals) or {str(item.Id) for item in _id_doc_objects(doc)} != original_ids):
        raise RuntimeError('The bound document changed during checkpoint verification.')
    facts = {'files': [{'id': published[1], 'name': os.path.basename(target), 'path': target, 'format': '3dm',
        'mimeType': 'model/vnd.rhino', 'size': published[0]}],
        'readback': {'verified': True, 'publishedVerified': True, 'objectCount': len(inventory), 'units': units, 'objects': inventory},
        'sourceState': {'pid': pid, 'processToken': process_token, 'documentId': document_id,
            'pathBefore': source_path, 'pathAfter': str(doc.Path or ''),
            'modifiedBefore': source_modified, 'modifiedAfter': bool(doc.Modified),
            'pathPreserved': str(doc.Path or '') == source_path, 'modifiedPreserved': bool(doc.Modified) == source_modified}}
    return '${CHECKPOINT_PREFIX}' + json.dumps(facts, allow_nan=False)
`;
}

// A historical receipt can be checked against the bound live document
// without granting the script a file write or a document modification.
export function verifyCheckpointScript(directory, binding, deliveryPath) {
  return `${checkpointPrelude(deliveryPath ?? join(directory, 'working.3dm'), binding)}
published, inventory = read_verified_checkpoint(target)
print(checkpoint_receipt(published, inventory))
`;
}

export function checkpointScript(directory, suffix, binding) {
  // The account- and conversation-scoped directory can already occupy 230
  // characters. Keep the temporary file and backup beside the destination.
  const temporary = join(directory, `~${suffix.slice(0, 12)}.3dm`);
  return `${checkpointPrelude(join(directory, 'working.3dm'), binding)}
from Rhino.FileIO import FileWriteOptions
temporary = ${JSON.stringify(temporary)}
if os.path.lexists(temporary):
    raise RuntimeError('Another checkpoint already occupies this temporary filename.')
moved = False
try:
    options = FileWriteOptions()
    try:
        options.FileVersion = 8
        options.SuppressDialogBoxes = True
        options.WriteUserData = True
        options.UpdateDocumentPath = False
        options.WriteSelectedObjectsOnly = False
        options.WriteGeometryOnly = False
        options.SuppressAllInput = True
        if not doc.Write3dmFile(temporary, options):
            raise RuntimeError('The independent Rhino checkpoint could not be written.')
    finally:
        options.Dispose()
    staged, _ = read_verified_checkpoint(temporary)
    if str(doc.Path or '') != source_path:
        raise RuntimeError('The checkpoint changed the source document path despite copy-only options.')
    doc.Modified = source_modified
    # Keep the prior copy through publication. If a filter or another writer
    # changes the published bytes, never certify them or overwrite them again.
    backup = temporary + '.bak'
    replacing = os.path.lexists(target)
    if replacing:
        from System.IO import File
        prior = os.lstat(target)
        if not stat.S_ISREG(prior.st_mode) or prior.st_nlink != 1:
            raise RuntimeError('The previous checkpoint is not a regular working file.')
        if os.path.lexists(backup):
            raise RuntimeError('Another checkpoint occupies the backup filename.')
        File.Replace(temporary, target, backup)
    else:
        os.rename(temporary, target)
    moved = True
    published, inventory = read_verified_checkpoint(target, staged)
    receipt = checkpoint_receipt(published, inventory)
    if replacing:
        retained = os.lstat(backup)
        if (not os.path.samestat(prior, retained) or prior.st_size != retained.st_size
                or prior.st_mtime_ns != retained.st_mtime_ns):
            raise RuntimeError('The previous checkpoint changed during publication.')
        os.remove(backup)
    print(receipt)
finally:
    if bool(doc.Modified) != source_modified:
        doc.Modified = source_modified
    if not moved and os.path.exists(temporary):
        os.remove(temporary)
`;
}
