"""Native rounded-section loft regression. Run this file with its exported 3DM to inspect it using rhino3dm."""
import hashlib
import math
from pathlib import Path

# Independent centers, proportions and corner radii exercise seam correspondence and both taper directions.
LAYERS = [
    dict(center=[-6, 4, -7], width=72, depth=36, radius=3.25),
    dict(center=[3, -2, 11], width=90, depth=31, radius=9),
    dict(center=[1, 6, 15], width=86, depth=38, radius=4.5),
]


def interpolate(first, second, fraction):
    def mix(a, b):
        return a + fraction * (b - a)
    return dict(center=[mix(a, b) for a, b in zip(first['center'], second['center'])],
                **{key: mix(first[key], second[key]) for key in ('width', 'depth', 'radius')})


def verify_rounded_loft(root, call):
    folder = Path(root) / 'rounded-rectangle'
    folder.mkdir(parents=True)
    assert call(str(folder), 'context', {})['capabilities']['roundedRectangleSections'] is True

    def build(**args):
        return call(str(folder), 'build', {'operation': 'loft', **args})

    receipt = build(name='Variable cross sections', roundedRectangleSections=LAYERS)
    part, = receipt['objects']
    assert receipt['committed'] and part['valid'] and part['closed']
    def area(s):
        return s['width'] * s['depth'] - (4 - math.pi) * s['radius'] ** 2
    volume = sum((b['center'][2] - a['center'][2]) / 6 * (area(a) + 4*area(interpolate(a, b, .5)) + area(b))
                 for a, b in zip(LAYERS, LAYERS[1:]))
    assert math.isclose(part['volume'], volume, rel_tol=1e-6), (part['volume'], volume)
    reverse = build(ids=[part['id']], name='Variable cross sections', roundedRectangleSections=LAYERS[::-1])
    updated, = reverse['objects']
    assert reverse['committed'] and math.isclose(updated['volume'], volume, rel_tol=1e-6)
    def checkpoint():
        return hashlib.sha256((folder / 'working.3dm').read_bytes()).hexdigest()
    saved = checkpoint()
    for changes, hint in [
        ({'roundedRectangleSections': LAYERS[:1]}, '2–12'),
        ({'roundedRectangleSections': [LAYERS[0], dict(LAYERS[1], radius=16)]}, 'radius'),
        ({'roundedRectangleSections': [LAYERS[0], LAYERS[2], LAYERS[1]]}, 'ordered'),
        ({'roundedRectangleSections': [LAYERS[0], LAYERS[0]]}, 'ordered'),
        ({'roundedRectangleSections': LAYERS, 'sections': []}, 'without sections'),
        ({'roundedRectangleSections': LAYERS, 'profileCurve': 'smooth'}, 'without sections'),
        ({'operation': 'box', 'roundedRectangleSections': LAYERS, 'size': [2,3,4]}, 'only supported for loft'),
    ]:
        try:
            build(ids=[updated['id']], **changes)
        except Exception as error:
            assert hint in str(error), str(error)
        else:
            raise AssertionError('Invalid rounded loft accepted')
        assert checkpoint() == saved
    exported = call(str(folder), 'export', {})
    obj, = exported['readback']['objects']
    assert exported['readback']['verified'] and obj['id'] == updated['id'] and obj['boundaryEdgeCount'] == 0
    return Path(exported['files'][0]['path'])


def verify_thin_frame(root, call):
    folder = Path(root) / 'thin-frame'
    folder.mkdir(parents=True)
    def rpc(tool, args):
        return call(str(folder), tool, args)
    rpc('context', {})
    def prism(name, width, depth, radius, z0, z1):
        layers = [dict(center=[8,-4,z], width=width, depth=depth, radius=radius) for z in (z0,z1)]
        return rpc('build', dict(operation='loft', name=name, roundedRectangleSections=layers))
    outer, = prism('Perimeter', 52, 29, 5, 4, 5.5)['objects']
    parts = prism('Opening tool', 50, 27, 4, 3, 7)['objects']
    cutter, = [p for p in parts if p['id'] != outer['id']]
    cut = rpc('build', dict(operation='difference', ids=[outer['id'],cutter['id']], removedMaterialPoints=[[8,-4,4.75]]))
    frame, = cut['objects']
    assert cut['materialRemoval']['status'] == 'passed' and frame['closed'] and frame['valid']
    volume = 1.5 * ((52*29 - 50*27) - (4-math.pi)*(5**2 - 4**2))
    assert math.isclose(frame['volume'],volume,rel_tol=1e-6)
    for got, want in zip(frame['min'] + frame['max'], [-18,-18.5,4,34,10.5,5.5]):
        assert abs(got-want) < 1e-6
    export = rpc('export', {})
    assert export['readback']['verified'] and export['readback']['objects'][0]['id'] == frame['id']
    return Path(export['files'][0]['path'])


def inspect_archive(path):
    import rhino3dm as rh
    archive = rh.File3dm.Read(str(path))
    obj, = archive.Objects
    solid = obj.Geometry
    assert isinstance(solid, rh.Brep) and solid.IsValid and solid.IsSolid
    # Slice the saved side surfaces at actual heights, independently of their U/V orientation.
    # Classify each isocurve as an exact line or circular arc and check tangency endpoints/width/depth.
    sides = []
    for face in solid.Faces:
        ranges = [face.Domain(i) for i in (0, 1)]
        for axis in (0, 1):
            def height(parameter, axis=axis, face=face, ranges=ranges):
                uv = [r.T0 for r in ranges]
                uv[axis] = parameter
                return face.PointAt(*uv).Z
            domain = ranges[axis]
            za, zb = height(domain.T0), height(domain.T1)
            if abs(za-zb) > 1e-6:
                sides.append((face, axis, domain, height, za, zb))
                break
    tol = 1e-5
    results = []
    for a, b in zip(LAYERS, LAYERS[1:]):
        for fraction in (0, .25, .5, .75, 1):
            section = interpolate(a, b, fraction)
            cx, cy, z = section['center']
            w, d, r = section['width']/2, section['depth']/2, section['radius']
            segments = {}
            endpoints = set()
            key = lambda x,y: (round(x,5), round(y,5))
            for face, axis, domain, height, za, zb in sides:
                if z < min(za,zb)-tol or z > max(za,zb)+tol:
                    continue
                low, high = domain.T0, domain.T1
                for _ in range(48):
                    mid = (low + high)/2
                    if (height(mid) < z) == (za < zb): low = mid
                    else: high = mid
                curve = face.IsoCurve(1-axis, (low+high)/2)
                if curve.IsLinear(tol):
                    kind = 'line'
                else:
                    arc = curve.TryGetArc(tol)
                    assert arc and abs(arc.Radius-r) < tol and abs(arc.AngleRadians-math.pi/2) < tol
                    assert abs(abs(arc.Center.X-cx) - (w-r)) < tol and abs(abs(arc.Center.Y-cy) - (d-r)) < tol
                    kind = 'arc'
                start, end = curve.PointAtStart, curve.PointAtEnd
                assert abs(start.Z-z) < tol and abs(end.Z-z) < tol
                mid = curve.PointAt((curve.Domain.T0 + curve.Domain.T1)/2)
                dx, dy = abs(mid.X-cx) - (w-r), abs(mid.Y-cy) - (d-r)
                signed_distance = math.hypot(max(dx,0), max(dy,0)) + min(max(dx,dy),0) - r
                assert abs(signed_distance) < tol and abs(mid.Z-z) < tol
                pair = tuple(sorted((key(start.X,start.Y),key(end.X,end.Y))))
                segments[pair] = kind
                endpoints.update(pair)
            expected = {key(cx+sx*x, cy+sy*y) for sx in (-1,1) for sy in (-1,1)
                        for x,y in ((w-r,d),(w,d-r))}
            assert endpoints == expected and list(segments.values()).count('line') == 4 and list(segments.values()).count('arc') == 4, (section, segments)
            results.append(section)
    return results


def inspect_frame_archive(path):
    import rhino3dm as rh
    obj, = rh.File3dm.Read(str(path)).Objects
    solid = obj.Geometry
    assert solid.IsValid and solid.IsSolid
    for z in (4, 5.5):
        arcs = {}
        straight_x, straight_y = [], []
        for edge in solid.Edges:
            start, end = edge.PointAtStart, edge.PointAtEnd
            if max(abs(start.Z-z), abs(end.Z-z)) > 1e-6:
                continue
            if edge.IsLinear(1e-6):
                if abs(start.X-end.X) < 1e-6: straight_x.append(round(start.X,6))
                else:
                    assert abs(start.Y-end.Y) < 1e-6
                    straight_y.append(round(start.Y,6))
            else:
                arc = edge.TryGetArc(1e-6)
                assert arc and abs(arc.AngleRadians-math.pi/2) < 1e-6
                center = (round(arc.Center.X,6), round(arc.Center.Y,6))
                arcs.setdefault(center, []).append(round(arc.Radius,6))
        assert sorted(straight_x) == [-18,-17,33,34] and sorted(straight_y) == [-18.5,-17.5,9.5,10.5]
        assert len(arcs) == 4 and all(sorted(radii) == [4,5] for radii in arcs.values())


if __name__ == '__main__':
    import sys
    sections = inspect_archive(sys.argv[1])
    if len(sys.argv) > 2:
        inspect_frame_archive(sys.argv[2])
        print('PASS independent 1 mm wall and 1.5 mm height checks at both ends')
    print('PASS independent 3DM contour checks at', len({s['center'][2] for s in sections}), 'section heights')
