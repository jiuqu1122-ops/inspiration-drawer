import { isDeepStrictEqual } from 'node:util';

export const REPAIR_PREFIX = 'DRAWER_RHINO_REPAIR_V1 ';
const lower = name => String(name ?? '').trim().toLowerCase();
const point = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
function repairSolid(item) {
  // The probe can classify meshes and converted Extrusions as solids too.
  // The checkpoint's independent closure and volume tests require native Breps.
  return item.geometryType === 'Rhino.Geometry.Brep' && item.valid === true && item.isValid === true
    && item.bboxValid === true && point(item.min) && point(item.max)
    && item.isSolid === true && item.solidOrientation === 'Outward'
    && typeof item.fingerprint === 'string' && !!item.fingerprint
    && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(item.id) && item.id !== '00000000-0000-0000-0000-000000000000';
}

export function matchesRepairBaseline(identity, before, expected, parts) {
  return identity.documentPath === '' && identity.objectCount === before.objectCount
    && before.objectCount > 0 && before.objectCount <= 100 && before.tolerance > 0 && !!before.units
    // Snapshot numbers such as -0.0 are canonicalized to 0 in stored JSON.
    && isDeepStrictEqual(JSON.parse(JSON.stringify(before)), expected)
    && new Set(before.objects.map(item => lower(item.id))).size === before.objectCount
    && before.objects.every(item => repairSolid(item)
      && !parts.some(part => lower(part.name) === lower(item.name)));
}

// Reuse the exact read-only probe for the check inside the Rhino UI thread.
// Include only the definitions: the probe's stdout is not a commit receipt.
export function guardRepairDocument(snapshotProgram, target, expected) {
  const end = snapshotProgram.lastIndexOf('print(_ID_DOC_SNAPSHOT_MARKER+');
  if (end < 0) throw new Error('Missing Rhino document probe.');
  return `${snapshotProgram.slice(0, end)}
from System.Diagnostics import Process
import json
_doc = __rhino_doc__
_expected = json.loads(${JSON.stringify(JSON.stringify(expected))})
def _check_target():
    process = Process.GetCurrentProcess()
    if (int(process.Id) != ${target.pid} or str(process.StartTime.ToUniversalTime().Ticks) != ${JSON.stringify(target.processToken)}
        or int(_doc.RuntimeSerialNumber) != ${target.documentId} or str(_doc.Path or '')):
        raise RuntimeError('The bound Rhino draft identity changed.')
def _guard_draft():
    _check_target()
    if int(_id_doc_count(_doc)) != _expected['objectCount'] or _id_doc_snapshot(_doc) != _expected:
        raise RuntimeError('The bound Rhino draft changed before append or checkpoint.')
_guard_draft()
`;
}

// The plan contains only typed, allowlisted operations and numeric data. Never
// interpolate the original script or execute user code, even for validation.
export function repairScript(snapshotProgram, target, before, operationId, plan) {
  return `${guardRepairDocument(snapshotProgram, target, before)}
import math
import Rhino
from System import Guid
from System.Collections.Generic import List
rg = Rhino.Geometry
_plan = json.loads(${JSON.stringify(JSON.stringify(plan))})
_values = []
def _value(arg, degree=False):
    if isinstance(arg, dict):
        return _values[arg['ref']]
    if isinstance(arg, list):
        points = List[rg.Point3d]()
        for point in arg:
            points.Add(_value(point))
        return points
    # JSON erases the decimal point of integral doubles. Bind coordinates,
    # dimensions and tolerances as Double, degree as Int32 and flags as Boolean.
    if type(arg) in (int, float):
        return int(arg) if degree else float(arg)
    return arg

for step in _plan['steps']:
    member = rg
    for key in step['key'].split('.'):
        member = getattr(member, key)
    if 'args' in step:
        values = [_value(arg, step['key'] == 'Curve.CreateInterpolatedCurve' and i == 1)
                  for i, arg in enumerate(step['args'])]
        item = member(*values)
    else:
        item = member
    if step['key'] == 'Brep.CreatePipe':
        if item is None or len(item) != 1:
            raise RuntimeError('Pipe must return exactly one solid.')
        item = item[0]
    if item is None or not getattr(item, 'IsValid', True):
        raise RuntimeError('Invalid in-memory repair geometry.')
    _values.append(item)

def _unique_name(name):
    return str(name or '').strip().casefold()
_originals = list(_id_doc_objects(_doc))
_names = {_unique_name(obj.Name) for obj in _originals}
_geometries = [obj.Geometry for obj in _originals]
_layer = _doc.Layers.CurrentLayer
if _layer is None or _layer.IsLocked or not _layer.IsVisible:
    raise RuntimeError('The current draft layer is not writable and visible.')
_prepared = []
for part in _plan['parts']:
    name, geometry = part['name'], _value(part)
    if not isinstance(geometry, rg.Brep) or not geometry.IsValid or not geometry.IsSolid:
        raise RuntimeError('Repair parts must be valid closed Breps.')
    if str(geometry.SolidOrientation) == 'Inward':
        geometry.Flip()
    if str(geometry.SolidOrientation) != 'Outward' or not geometry.GetBoundingBox(True).IsValid:
        raise RuntimeError('Invalid repair solid orientation or bounds.')
    volume = float(geometry.GetVolume())
    if not math.isfinite(volume) or volume <= 0:
        raise RuntimeError('Invalid repair solid volume.')
    if _unique_name(name) in _names:
        raise RuntimeError('Duplicate repair part name.')
    if any(rg.GeometryBase.GeometryEquals(existing, geometry)
           or (isinstance(existing, rg.Brep) and existing.IsDuplicate(geometry, _doc.ModelAbsoluteTolerance))
           for existing in _geometries):
        raise RuntimeError('Duplicate repair part geometry.')
    attr = Rhino.DocObjects.ObjectAttributes()
    attr.Name, attr.LayerIndex = name, _layer.Index
    _names.add(_unique_name(name))
    _geometries.append(geometry)
    _prepared.append((geometry, attr))

# Build every part first. Recheck the bound target immediately before mutation.
_guard_draft()
_added = []
_undo = _doc.BeginUndoRecord('Append missing draft parts')
try:
    for geometry, attr in _prepared:
        object_id = _doc.Objects.AddBrep(geometry, attr)
        if not object_id or object_id == Guid.Empty:
            raise RuntimeError('Failed to add a repair part.')
        _added.append((object_id, attr.Name))
    _check_target()
    _after = _id_doc_snapshot(_doc)
    _by_id = {obj['id']: obj for obj in _after['objects']}
    if (_after['objectCount'] != _expected['objectCount'] + len(_added)
        or any(_by_id.get(obj['id']) != obj for obj in _expected['objects'])
        or any(_by_id[str(oid)]['name'] != name or not _by_id[str(oid)]['valid']
               or not _by_id[str(oid)]['isSolid'] for oid, name in _added)):
        raise RuntimeError('The repair did not preserve the original objects.')
except Exception:
    # Roll back only IDs returned by this append, never previous or foreign IDs.
    for oid, _ in reversed(_added):
        try:
            _doc.Objects.Delete(oid, True)
        except Exception:
            pass
    raise
finally:
    if _undo:
        _doc.EndUndoRecord(_undo)
print('${REPAIR_PREFIX}' + json.dumps({'operationId': ${JSON.stringify(operationId)}, 'parts': [
    {'id': str(oid), 'name': name} for oid, name in _added
]}, ensure_ascii=True))
`;
}

export function verifiedRepairDelta(before, after, parts, marker, operationId) {
  if (marker?.operationId !== operationId || !Array.isArray(marker.parts) || marker.parts.length !== parts.length
    || after.objectCount !== before.objectCount + parts.length || before.units !== after.units || before.tolerance !== after.tolerance) return false;
  const objects = new Map(after.objects.map(obj => [obj.id, obj]));
  const fingerprints = new Set(before.objects.map(obj => obj.fingerprint));
  for (const original of before.objects) {
    if (!isDeepStrictEqual(objects.get(original.id), original)) return false;
    objects.delete(original.id);
  }
  for (const [index, part] of marker.parts.entries()) {
    const added = objects.get(part?.id);
    if (!added || !repairSolid(added) || fingerprints.has(added.fingerprint) || part.name !== parts[index].name
      || added.name !== part.name) return false;
    fingerprints.add(added.fingerprint);
    objects.delete(part.id);
  }
  return objects.size === 0;
}

export function verifiedRepairCheckpoint(after, saved) {
  const read = saved.readback;
  if (saved.outcome !== 'completed' || saved.error || saved.checkpointFailed || saved.resultOmitted
    || saved.sourceState?.pathPreserved !== true || saved.sourceState?.modifiedPreserved !== true
    || read?.verified !== true || read.objectCount !== after.objectCount || read.units !== after.units) return false;
  const objects = new Map(read.objects.map(obj => [obj?.id, obj]));
  return after.objects.every(obj => {
    const readObject = objects.get(obj.id);
    return readObject && readObject.name === obj.name && readObject.valid === true
      && readObject.type === 'Brep' && readObject.closed === true && Number.isFinite(readObject.volume) && readObject.volume > 0;
  });
}
