"""Real Rhino delivery regression. Run with the Headless executable and Rhino System directory."""
from __future__ import print_function
import base64
import hashlib
import json
import os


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
