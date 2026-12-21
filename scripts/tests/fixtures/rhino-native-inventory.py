"""Run all three fixed programs against a document whose default iterator misses hidden objects."""
import contextlib
import copy
import hashlib
import io
import json
import math
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace as NS
from unittest.mock import patch


class Settings:
    NormalObjects = LockedObjects = ActiveObjects = True
    HiddenObjects = IdefObjects = DeletedObjects = ReferenceObjects = False
    IncludeLights = IncludeGrips = IncludePhantoms = False
    VisibleFilter = SelectedObjectsFilter = False


class Point:
    IsValid = True

    def GetType(self):
        return NS(Name='Point', FullName='Rhino.Geometry.Point')

    def GetBoundingBox(self, accurate):
        return NS(IsValid=True, Min=NS(X=1, Y=2, Z=3), Max=NS(X=1, Y=2, Z=3))

    def DataCRC(self, seed):
        return 19


def part(key):
    attr = NS(ObjectId=key, Name=key, Visible=key != 'hidden', LayerIndex=2, MaterialIndex=5, MaterialSource='object')
    return NS(Id=key, Name=key, ObjectType='Point', Geometry=Point(), Attributes=attr,
              IsDeleted=key == 'deleted', IsReference=key == 'reference',
              IsLocked=key == 'locked', IsHidden=key == 'hidden')


stored = ['normal', 'hidden', 'hidden-layer', 'locked', 'locked-layer', 'block-part']
rows = [part(key) for key in stored + ['deleted', 'reference', 'grip', 'phantom', 'light']]


class Table:
    def GetObjectList(self, settings):
        assert settings.ActiveObjects and settings.NormalObjects
        assert not (settings.SelectedObjectsFilter or settings.VisibleFilter)
        assert not (settings.IncludeGrips or settings.IncludePhantoms or settings.IncludeLights)
        assert not (settings.DeletedObjects or settings.ReferenceObjects)
        if settings.IdefObjects:
            return [rows[5]]
        switches = [True, settings.HiddenObjects, settings.HiddenObjects, settings.LockedObjects,
                    settings.LockedObjects]
        return [obj for obj, enabled in zip(rows, switches) if enabled]

    def ObjectCount(self, settings):
        return len(self.GetObjectList(settings))

    def __iter__(self):
        return iter(self.GetObjectList(Settings()))

    @property
    def Count(self):
        return self.ObjectCount(Settings())


class Options:
    def Dispose(self):
        events.append('closed writer')
        if mode == 'delayed-final-block':
            with Path(self.path).open('ab') as out:
                out.write(payload[-4096:])


def write(path, options):
    assert not options.UpdateDocumentPath and not options.WriteSelectedObjectsOnly
    events.append('write')
    options.path = path
    Path(path).write_bytes(payload[:-4096] if mode == 'delayed-final-block' else payload)
    doc.Modified = False
    return mode != 'write-failure'


def read(path):
    if Path(path) == target:
        assert not events or events[-1] in ('replace', 'closed reader')
        if mode == 'invalid-final-geometry':
            archive.Objects[0].Geometry.DataCRC = lambda seed: 95
    else:
        assert events == ['write', 'closed writer']
    assert Path(path).read_bytes() == payload
    events.append('read')
    if mode == 'changed-during-readback':
        Path(path).write_bytes(b'X' * len(payload))
    return archive


def replace(path, dest, backup):
    assert events == ['write', 'closed writer', 'read', 'closed reader']
    events.append('replace')
    os.rename(dest, backup)
    os.rename(path, dest)
    if mode == 'changed-after-replace':
        with Path(dest).open('ab') as out:
            out.write(b'X' * 4096)
    if mode == 'same-size-after-replace':
        Path(dest).write_bytes(b'X' * len(payload))


def run(script, prefix):
    with contextlib.redirect_stdout(io.StringIO()) as output:
        exec(script, {'__rhino_doc__': doc})
    line = output.getvalue().strip()
    assert line.startswith(prefix), line
    return json.loads(line[len(prefix):])


def checked_copy(mode):
    handles = []
    real_fstat = os.fstat

    def measure(fd):
        handles.append(fd)
        stat = real_fstat(fd)
        # Simulate a short read, a change of length, or a same-size edit.
        size_delta = int(mode == 'short-read' or (mode == 'grew' and len(handles) == 2))
        time_delta = int(mode == 'edited' and len(handles) == 2)
        return NS(st_size=stat.st_size + size_delta, st_mtime_ns=stat.st_mtime_ns + time_delta,
                  st_mode=stat.st_mode, st_ino=stat.st_ino, st_dev=stat.st_dev, st_nlink=stat.st_nlink)

    with patch.object(os, 'fstat', measure), patch.object(os.path, 'getsize', side_effect=AssertionError):
        result = run(checkpoint, 'DRAWER_RHINO_CHECKPOINT_V1 ')
    assert len(handles) == 8 and handles[::2] == handles[1::2]
    assert events == (['write', 'closed writer', 'read', 'closed reader'] +
                      ([] if mode == 'first-save' else ['replace']) + ['read', 'closed reader'])
    file, = result['files']
    assert type(file['size']) is int and file['size'] == len(payload)
    assert file['id'] == hashlib.sha256(payload).hexdigest()
    assert result['readback']['publishedVerified'] is True
    events.clear()
    assert run(verify, 'DRAWER_RHINO_CHECKPOINT_V1 ') == result
    assert events == ['read', 'closed reader']
    return result['readback']


identity, snapshot, checkpoint, verify = json.load(sys.stdin)
doc = NS(Objects=Table(), RuntimeSerialNumber=7, Name='Fixture', Modified=True, Path='',
         Layers={2: NS(Id='layer')}, Materials={5: NS(Id='ink')},
         ModelUnitSystem='Millimeters', ModelAbsoluteTolerance=0.01,
         ModelAngleToleranceRadians=math.radians(0.7), Write3dmFile=write)
current = NS(Id=7301, StartTime=NS(ToUniversalTime=lambda: NS(Ticks=638000000000000001)))
sys.modules['System.Diagnostics'] = NS(Process=NS(GetCurrentProcess=lambda: current))
geometry = NS(Brep=type('Brep', (), {}), Extrusion=type('Extrusion', (), {}), Surface=type('Surface', (), {}),
              Mesh=type('Mesh', (), {}), SubD=type('SubD', (), {}), Curve=type('Curve', (), {}),
              GeometryBase=NS(GeometryEquals=lambda a, b: a.DataCRC(0) == b.DataCRC(0)), VolumeMassProperties=None)
sys.modules['Rhino'] = NS(Geometry=geometry, DocObjects=NS(ObjectEnumeratorSettings=Settings))
sys.modules['Rhino.Geometry'] = geometry
sys.modules['Rhino.FileIO'] = NS(File3dm=NS(Read=read), FileWriteOptions=Options)
sys.modules['System.IO'] = NS(File=NS(Replace=replace))

assert doc.Objects.Count < len(stored)
facts = run(identity, 'DRAWER_RHINO_IDENTITY_V1 ')
assert facts['objectCount'] == len(stored)
assert facts['modelSettings'] == {'units': 'Millimeters', 'absoluteTolerance': 0.01,
                                  'angleToleranceRadians': math.radians(0.7)}
with patch.object(doc, 'ModelAbsoluteTolerance', float('nan')):
    assert run(identity, 'DRAWER_RHINO_IDENTITY_V1 ')['modelSettings'] is None
del doc.ModelAngleToleranceRadians
assert run(identity, 'DRAWER_RHINO_IDENTITY_V1 ')['modelSettings'] is None
live = run(snapshot, 'INSPIRATION_DOCUMENT_GEOMETRY_V1:')
assert live['objectCount'] == len(stored)
assert [obj['id'] for obj in live['objects']] == sorted(stored)
assert [obj['id'] for obj in live['objects'] if obj['hidden']] == ['hidden']
assert [obj['id'] for obj in live['objects'] if obj['locked']] == ['locked']

class Shell(Point, geometry.SubD):
    Vertices, Edges, Faces = NS(Count=1060), NS(Count=2120), NS(Count=1060)
    IsSolid = True

    def GetType(self):
        return NS(Name='SubD', FullName='Rhino.Geometry.SubD')


rows[1].Geometry = Shell()
with tempfile.TemporaryDirectory() as folder:
    cwd = Path.cwd()
    try:
        os.chdir(folder)
        target = Path('working.3dm')
        for mode, expected in [('ok', None), ('first-save', None), ('delayed-final-block', None),
                               ('write-failure', 'could not be written'),
                               ('changed-during-readback', 'changed during native readback'),
                               ('changed-after-replace', 'changed during publication'),
                               ('same-size-after-replace', 'changed during publication'),
                               ('invalid-final-geometry', 'geometry differs'),
                               ('short-read', 'changed during hashing'),
                               ('grew', 'changed during hashing'), ('edited', 'changed during hashing'),
                               ('missing', 'missing 1, extra 0'), ('extra', 'missing 0, extra 1'),
                               ('substitution', 'missing 1, extra 1'), ('duplicate', 'Duplicate checkpoint object IDs'),
                               ('units', 'units changed'), ('attributes', 'attributes changed'),
                               ('renumbered', None), ('layer-swap', 'changed during readback (layer)'),
                               ('material-swap', 'changed during readback (material)'),
                               ('source', 'changed during readback (material)'), ('geometry', 'geometry differs')]:
            events = []
            payload = b'checkpoint' * (110000 if mode == 'ok' else 1)
            if mode == 'delayed-final-block':
                payload = b'A' * 538259 + b'B' * 4096
            target.write_bytes(b'previous')
            if mode == 'first-save':
                target.unlink()
            objects = copy.deepcopy(rows[:len(stored)])
            archive = NS(Objects=objects, Settings=NS(ModelUnitSystem='Millimeters'), Dispose=lambda: events.append('closed reader'),
                         Layers=copy.deepcopy(doc.Layers), Materials=copy.deepcopy(doc.Materials))
            if mode == 'renumbered':
                archive.Layers[0] = archive.Layers.pop(2)
                archive.Materials[1] = archive.Materials.pop(5)
                for obj in objects:
                    obj.Attributes.LayerIndex = 0
                    obj.Attributes.MaterialIndex = 1
            if mode == 'layer-swap':
                archive.Layers[2].Id = 'other-layer'
            if mode == 'material-swap':
                archive.Materials[5].Id = 'other-material'
            if mode == 'source':
                objects[1].Attributes.MaterialSource = 'layer'
            if mode == 'missing':
                del objects[2]
            if mode == 'extra':
                objects.append(part('foreign'))
            if mode == 'substitution':
                objects[2] = part('foreign')
            if mode == 'duplicate':
                objects[2] = objects[0]
            if mode == 'units':
                archive.Settings.ModelUnitSystem = 'Meters'
            if mode == 'attributes':
                objects[2].Attributes.LayerIndex += 1
            if mode == 'geometry':
                objects[2].Geometry.DataCRC = lambda seed: 99
            objects.reverse()
            try:
                saved = checked_copy(mode)
            except RuntimeError as error:
                assert expected and expected in str(error), (mode, str(error))
                if mode in ('changed-after-replace', 'same-size-after-replace', 'invalid-final-geometry'):
                    backup, = Path('.').glob('*.bak')
                    assert backup.read_bytes() == b'previous'
                    assert (target.read_bytes() == payload) == (mode == 'invalid-final-geometry')
                    backup.unlink()
                else:
                    assert target.read_bytes() == b'previous'
                assert events[:2] == ['write', 'closed writer'] and events.count('write') == 1
                assert events.count('read') == events.count('closed reader')
            else:
                assert expected is None and saved['verified'] and saved['objectCount'] == len(stored)
                assert [obj['id'] for obj in saved['objects']] == stored
                assert saved['objects'][1]['controlNet'] == dict(vertexCount=1060, edgeCount=2120, faceCount=1060, isSolid=True)
                assert 'controlNet' not in saved['objects'][0]
                assert target.read_bytes() == payload
            assert doc.Modified and not doc.Path and list(Path('.').iterdir()) == [target]
    finally:
        os.chdir(cwd)
