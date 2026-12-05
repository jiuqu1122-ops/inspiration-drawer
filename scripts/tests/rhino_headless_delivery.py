"""Real Rhino delivery regression. Run with the Headless executable and Rhino System directory."""
from __future__ import print_function
import base64
import hashlib
import json
import os
import shutil
from rhino_rounded_rectangle_loft import verify_rounded_loft, verify_thin_frame


def verify(root, call):
    """call(folder, tool, arguments) returns the native result or raises with the host diagnostic."""
    a = os.path.join(root, 'conversation-a', 'rhino', 'workspace-a')
    b = os.path.join(root, 'conversation-b', 'rhino', 'workspace-b')
    for folder in (a, b):
        os.makedirs(folder)
        assert call(folder, 'context', {})['capabilities']['guardedRemove'] is True

    def ids(result):
        return set(obj['id'] for obj in result['objects'])

    def checkpoint(folder):
        with open(os.path.join(folder, 'working.3dm'), 'rb') as file:
            return hashlib.sha256(file.read()).hexdigest()

    def reject(folder, tool, args, diagnostic):
        try:
            call(folder, tool, args)
        except Exception as error:
            assert diagnostic in str(error), str(error)
        else:
            raise AssertionError('Expected rejection ' + diagnostic)

    def build(folder, **args):
        receipt = call(folder, 'build', args)
        assert receipt['committed'] and receipt['operation'] == args['operation']
        return ids(receipt)

    def export(folder, expected):
        receipt = call(folder, 'export', {})
        assert receipt['readback']['verified'] and ids(receipt['readback']) == expected
        file = receipt['files'][0]
        assert os.path.dirname(os.path.abspath(file['path'])) == os.path.abspath(folder)
        assert os.path.getsize(file['path']) == file['size'] and os.path.isfile(file['previewPath'])
        with open(file['path'], 'rb') as archive:
            assert hashlib.sha256(archive.read()).hexdigest() == checkpoint(folder)

    verify_rounded_loft(root, call)
    verify_thin_frame(root, call)

    # Real open-container regression: a contained cutter ends 1 mm below the rim.
    box_dir = os.path.join(root, 'container')
    os.makedirs(box_dir)
    assert call(box_dir, 'context', {})['capabilities']['cutterExtension'] is True
    assert call(box_dir, 'context', {})['capabilities']['objectTransparency'] is True
    outer, = build(box_dir, operation='box', name='Housing', size=[174, 100, 116], color='#BCDDE4', transparency=0.76)
    lid, = build(box_dir, operation='box', name='Lid', origin=[-3,-3,108], size=[180,106,12]) - {outer}
    cutter, = build(box_dir, operation='box', name='Cutter', origin=[2,2,3], size=[170,96,112]) - {outer, lid}
    difference = dict(operation='difference', name='Hollow housing', ids=[outer, cutter], preserveIds=[lid],
                      removedMaterialPoints=[[10,10,10], [87,50,50]])
    glass = next(o['material'] for o in call(box_dir, 'inspect', {})['objects'] if o['id'] == outer)
    assert glass['diffuse'] == '#BCDDE4' and abs(glass['transparency'] - 0.76) < 1e-9
    # Exercise both the short in-workspace review name and the native MAX_PATH fallback.
    for depth in (212, 292):
        long_dir = os.path.join(root, 'depth-' + str(depth))
        while len(long_dir) + 72 < depth:
            long_dir = os.path.join(long_dir, 'p' * 68)
        if len(long_dir) + 1 < depth:
            long_dir = os.path.join(long_dir, 'w' * (depth - len(long_dir) - 1))
        os.makedirs(long_dir)
        shutil.copyfile(os.path.join(box_dir, 'working.3dm'), os.path.join(long_dir, 'working.3dm'))
        export(long_dir, {outer, lid, cutter})
        assert checkpoint(long_dir) == checkpoint(box_dir)
    original = checkpoint(box_dir)
    reject(box_dir, 'build', dict(operation='box', size=[5,5,5], transparency=1.1), 'out of range')
    reject(box_dir, 'build', difference, '差集未返回实体')
    reject(box_dir, 'build', dict(difference, cutterExtension={'direction': '+Z', 'distance': -1}), 'out of range')
    assert checkpoint(box_dir) == original
    cut = call(box_dir, 'build', dict(difference, cutterExtension={'direction': '+Z', 'distance': 4}))
    proof = cut['materialRemoval']
    assert cut['committed'] and proof['status'] == 'passed' and proof['witnessCount'] == 2
    assert proof['targetId'] == outer and proof['preservedIds'] == [lid]
    shell, = proof['resultIds']
    assert ids(cut) == {lid, shell}
    part = next(obj for obj in cut['objects'] if obj['id'] == shell)
    assert part['valid'] and part['closed'] and abs(part['volume'] - (174*100*116 - 170*96*113)) < 0.01
    assigned = part['material']
    assert assigned['diffuse'] == glass['diffuse'] and assigned['transparency'] == glass['transparency']
    export(box_dir, {lid, shell})
    disk = call(box_dir, 'export', {})['readback']['objects']
    shell_on_disk = next(o for o in disk if o['id'] == shell)
    assert shell_on_disk['materialId'] == assigned['id'] and shell_on_disk['materialDiffuse'] == glass['diffuse']
    assert shell_on_disk['transparency'] == glass['transparency']
    assert next(o for o in disk if o['id'] == lid)['transparency'] is None

    optical_dir = os.path.join(root, 'subd-material')
    os.makedirs(optical_dir)
    call(optical_dir, 'context', {})
    subd, = build(optical_dir, operation='subd', name='Optical component', requireClosed=True, transparency=0.45,
                  cageVertices=[[0,0,0],[6,0,0],[6,4,0],[0,4,0],[0,0,3],[6,0,3],[6,4,3],[0,4,3]],
                  cageFaces=[[0,3,2,1],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]])
    optical = call(optical_dir, 'export', {})['readback']['objects'][0]
    assert optical['id'] == subd and optical['geometryType'] == 'SubD' and optical['transparency'] == 0.45

    bolt = build(a, operation='cylinder', name='bolt', radius=3, height=18)
    sibling = build(b, operation='box', name='sibling', size=[4, 5, 6])
    blank = build(a, operation='cylinder', name='blank', radius=5, height=4, origin=[20, 0, 0]) - bolt
    assert build(a, operation='remove', ids=list(blank), requireRemainingPart=True) == bolt
    assembly = build(a, operation='extrude', name='hex', points=[[25,0,0],[22.5,4.33,0],[17.5,4.33,0],[15,0,0],[17.5,-4.33,0],[22.5,-4.33,0]], vector=[0,0,4])
    cutter = build(a, operation='cylinder', name='hole', radius=2.5, height=8, origin=[20,0,-2]) - assembly
    assembly = build(a, operation='difference', name='nut', ids=list(assembly - bolt) + list(cutter))
    assert len(assembly) == 2 and bolt.issubset(assembly)
    before = checkpoint(a), checkpoint(b)
    assert base64.b64decode(call(a, 'preview', {})['data']).startswith(b'\x89PNG')
    export(b, sibling)
    reject(a, 'build', dict(operation='remove', ids=list(sibling)), 'does not exist')
    reject(a, 'build', dict(operation='remove', ids=list(assembly), requireRemainingPart=True), 'WOULD_EMPTY_WORKSPACE')
    assert ids(call(a, 'inspect', {})) == assembly and ids(call(b, 'inspect', {})) == sibling
    assert before == (checkpoint(a), checkpoint(b))
    # Independent readback verifies what is on disk. The caller decides whether the goal is met.
    export(a, assembly)
    replacement = build(a, operation='sphere', name='replacement', radius=6) - assembly
    assert build(a, operation='remove', ids=list(assembly), requireRemainingPart=True) == replacement
    export(a, replacement)
    assert build(b, operation='remove', ids=list(sibling)) == set()
    assert ids(call(b, 'inspect', {})) == set()
    reject(b, 'export', {}, 'There is no model to export')
    assert ids(call(a, 'inspect', {})) == replacement
    print('PASS preview, isolation, partial removal, rejected wipe, replacement, intentional clear and readback')


if __name__ == '__main__':
    import subprocess
    import sys
    import tempfile
    worker, system = map(os.path.abspath, sys.argv[1:])

    def rpc(folder, tool, args):
        request = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call', 'params': {'name': tool, 'arguments': args}}
        child = subprocess.run([worker, system, folder], input=json.dumps(request) + '\n', capture_output=True,
                               encoding='utf-8', timeout=75, cwd=system)
        for line in child.stdout.splitlines():
            if line.startswith('IDRAW_MCP '):
                reply = json.loads(line[len('IDRAW_MCP '):])
                if 'error' in reply:
                    raise RuntimeError(reply['error']['message'])
                return reply['result']
        raise RuntimeError(child.stderr or 'Missing native reply')

    with tempfile.TemporaryDirectory(prefix='rhino-delivery-') as workspace:
        verify(workspace, rpc)
