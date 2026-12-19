# DRAWER_STRUCTURED_GEOMETRY_V1
# This program is fixed. Only the validated JSON argument changes between calls.
import json
import math
import Rhino
import Rhino.Geometry as rg
import System
from System.Drawing import Color


def _drawer_prepare(doc, steps):
    if str(doc.ModelUnitSystem) in ('None', 'Unset', 'CustomUnits'):
        raise ValueError('Set document units before using millimeter dimensions.')
    scale = float(Rhino.RhinoMath.UnitScale(Rhino.UnitSystem.Millimeters, doc.ModelUnitSystem))
    tol = float(doc.ModelAbsoluteTolerance)
    if not all(math.isfinite(x) and x > 0 for x in (scale, tol)):
        raise ValueError('Invalid document units or tolerance.')

    def point(xyz):
        return rg.Point3d(*(v * scale for v in xyz))

    def single(items, action):
        if items is None or len(items) != 1:
            raise ValueError(action + ' must produce a single connected result.')
        return items[0]

    def check(solid):
        if solid is None or not solid.IsValid or not solid.IsSolid:
            raise ValueError('Expected a valid closed Brep. Check profiles, caps and intersections.')
        if str(solid.SolidOrientation) == 'Inward':
            solid.Flip()
        volume = float(solid.GetVolume())
        if str(solid.SolidOrientation) != 'Outward' or not math.isfinite(volume) or volume <= tol ** 3:
            raise ValueError('Invalid orientation or volume.')
        if not solid.GetBoundingBox(True).IsValid:
            raise ValueError('Invalid bounding box.')
        return solid

    def profile(coords, smooth=False, close=True):
        pts = [point(v) for v in coords]
        if close:
            if pts[0].DistanceTo(pts[-1]) <= tol:
                pts[-1] = pts[0]
            else:
                pts.append(pts[0])
        if any(a.DistanceTo(b) <= tol for a, b in zip(pts, pts[1:])):
            raise ValueError('Profile contains a segment shorter than document tolerance.')
        if smooth:
            curve = rg.Curve.CreateInterpolatedCurve(System.Array[rg.Point3d](pts), 3, rg.CurveKnotStyle.UniformPeriodic)
            if curve is None or not curve.IsPeriodic:
                raise ValueError('Periodic cubic section interpolation failed.')
        else:
            curve = rg.PolyCurve()
            for a, b in zip(pts, pts[1:]):
                if not curve.Append(rg.LineCurve(a, b)):
                    raise ValueError('Cannot join profile segments.')
        if not curve.IsValid or not curve.IsPlanar(tol) or (close and not curve.IsClosed):
            raise ValueError('Check profile planarity and closure.')
        crossings = rg.Intersect.Intersection.CurveSelf(curve, tol)
        if crossings is None or crossings.Count:
            raise ValueError('Profile is not simple.')
        return curve

    def loft(curves, kind):
        return rg.Brep.CreateFromLoft(System.Array[rg.Curve](curves), rg.Point3d.Unset, rg.Point3d.Unset, kind, False)

    def rounded(ring):
        cx, cy, cz = ring['center']
        x, y, r = ring['width'] / 2, ring['depth'] / 2, ring['radius']
        pts = [point([cx + u, cy + v, cz]) for u, v in (
            (-x+r, -y), (x-r, -y), (x, -y+r), (x, y-r),
            (x-r, y), (-x+r, y), (-x, y-r), (-x, -y+r))]
        segments = []
        for i in range(0, 8, 2):
            side = rg.Line(pts[i], pts[i+1])
            arc = rg.Arc(side.To, side.UnitTangent, pts[(i+2) % 8])
            if side.Length <= tol or not arc.IsValid or abs(arc.Radius - r * scale) > tol:
                raise ValueError('Rounded rectangle tangency failed. Check radius and tolerance.')
            segments.extend([rg.LineCurve(side.From, side.To), rg.ArcCurve(arc)])
        return segments

    def shell(step):
        if 'sections' in step:
            curves = [profile(ring, step.get('profileCurve') == 'smooth') for ring in step['sections']]
            return single(loft(curves, rg.LoftType.Normal), 'Loft')
        # Keep flats planar between sections by lofting corresponding edges.
        # A whole-profile arc-length loft would shift the tangent points.
        rings = [rounded(ring) for ring in step['roundedRectangleSections']]
        strips = []
        for edges in zip(*rings):
            faces = loft(list(edges), rg.LoftType.Straight)
            if faces is None or not len(faces):
                raise ValueError('Rounded rectangle strip loft failed.')
            strips.extend(faces)
        return single(rg.Brep.JoinBreps(System.Array[rg.Brep](strips), tol), 'Rounded rectangle join')

    # Operands live only in this map. No input can select a preexisting object.
    pending = {}

    def make(step):
        op = step['operation']
        if op in ('difference', 'union'):
            solids = [pending.pop(key)[0] for key in step['ids']]
            if op == 'union':
                return single(rg.Brep.CreateBooleanUnion(System.Array[rg.Brep](solids), tol), 'Union')
            body = solids[0]
            for cutter in solids[1:]:
                before = body.GetVolume()
                body = check(single(rg.Brep.CreateBooleanDifference(body, cutter, tol), 'Difference'))
                if before - body.GetVolume() <= tol ** 3:
                    raise ValueError('Cutter removed no measurable material.')
            return body
        if op == 'loft':
            return shell(step).CapPlanarHoles(tol)
        if op == 'extrude':
            direction = rg.Vector3d(*(v * scale for v in step['vector']))
            surface = rg.Surface.CreateExtrusion(profile(step['points']), direction)
            if surface is None:
                raise ValueError('Extrusion failed. Check the vector and profile.')
            return surface.ToBrep().CapPlanarHoles(tol)
        origin = point(step.get('origin', [0, 0, 0]))
        if op == 'sphere':
            return rg.Sphere(origin, step['radius'] * scale).ToBrep()
        plane = rg.Plane(origin, rg.Vector3d(*step.get('axis', [0, 0, 1])))
        if not plane.IsValid:
            raise ValueError('Invalid base plane.')
        if op == 'box':
            x, y, z = (rg.Interval(0.0, v * scale) for v in step['size'])
            return rg.Box(plane, x, y, z).ToBrep()
        if op == 'cylinder':
            base = rg.Circle(plane, step['radius'] * scale)
            return rg.Cylinder(base, step['height'] * scale).ToBrep(True, True)
        if op == 'revolve':
            meridian = profile(step['points'], close=False)
            axis = rg.Line(origin, plane.Normal, 1.0)
            surface = rg.RevSurface.Create(meridian, axis, 0.0, 2 * math.pi)
            if surface is None:
                raise ValueError('Revolution failed. Check axis and meridian.')
            return rg.Brep.CreateFromRevSurface(surface, True, True)
        raise ValueError('Unsupported operation.')

    for step in steps:
        name = step.get('name', step['operation'])
        try:
            pending[name] = (check(make(step)), step)
        except Exception as exc:
            raise ValueError('Before document writes: %s (%s): %s' % (name, step['operation'], exc)) from exc

    # Check all requested existing layers before adding anything to the document.
    for _, step in pending.values():
        index = doc.Layers.FindByFullPath(step['layer'], -1) if 'layer' in step else doc.Layers.CurrentLayerIndex
        if index >= 0:
            layer = doc.Layers[index]
            if layer is None or layer.IsLocked or not layer.IsVisible or layer.IsReference:
                raise ValueError('Requested layer is not writable and visible.')
    return scale, pending


def _drawer_build(doc, steps):
    # A preflight rejection is safe to correct. Never emit that marker after
    # crossing the write boundary, even when rolling back succeeded.
    try:
        scale, pending = _drawer_prepare(doc, steps)
    except Exception as exc:
        print('DRAWER_GEOMETRY_REJECTED_V1 ' + json.dumps({'error': str(exc)[:480]}, ensure_ascii=True))
        return

    added, parts = [], []
    undo = doc.BeginUndoRecord('Structured Rhino solids')
    try:
        for name, (solid, step) in pending.items():
            attr = Rhino.DocObjects.ObjectAttributes()
            attr.Name = name
            attr.LayerIndex = doc.Layers.CurrentLayerIndex
            if 'color' in step:
                rgb = bytes.fromhex(step['color'][1:])
                attr.ObjectColor = Color.FromArgb(*rgb)
                attr.ColorSource = Rhino.DocObjects.ObjectColorSource.ColorFromObject
            if 'layer' in step:
                layer_index = doc.Layers.FindByFullPath(step['layer'], -1)
                if layer_index < 0:
                    layer_index = doc.Layers.Add(step['layer'], Color.FromArgb(100, 120, 140))
                if layer_index < 0:
                    raise RuntimeError('Could not create layer ' + step['layer'])
                attr.LayerIndex = layer_index
            oid = doc.Objects.AddBrep(solid, attr)
            if oid == System.Guid.Empty:
                raise RuntimeError('Could not add ' + name)
            added.append(oid)
            obj = doc.Objects.FindId(oid)
            if obj is None or obj.Attributes.Name != name or obj.Attributes.LayerIndex != attr.LayerIndex:
                raise RuntimeError('Object identity or layer mismatch after adding ' + name)
            geometry = obj.Geometry
            if not geometry.IsValid or not geometry.IsSolid or str(geometry.SolidOrientation) != 'Outward':
                raise RuntimeError('Object failed solid readback: ' + name)
            dimensions = geometry.GetBoundingBox(True).Diagonal
            parts.append({'id': str(oid), 'name': name, 'layer': doc.Layers[attr.LayerIndex].Name,
                          'sizeMm': [round(v / scale, 6) for v in (dimensions.X, dimensions.Y, dimensions.Z)],
                          'volumeMm3': round(geometry.GetVolume() / scale ** 3, 6), 'solid': True})
    except Exception:
        # Undo only this call's returned IDs. Never delete a layer or a caller-supplied ID.
        for oid in reversed(added):
            doc.Objects.Delete(oid, True)
        raise
    finally:
        if undo:
            doc.EndUndoRecord(undo)
    print('DRAWER_STRUCTURED_GEOMETRY_V1 ' + json.dumps({'parts': parts}, ensure_ascii=True, allow_nan=False))
