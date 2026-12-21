__DRAWER_ANIMATE__ = False
__DRAWER_RECORD__ = False
import json, math, re, time
import Rhino
import Rhino.Geometry as rg
from System.Drawing import Color


def _drawer_part_role(name, layer):
    for label in (name, layer.lower()):
        label = label.replace("翻盖盒", "")
        if re.search(r"(?<![a-z])(?:hinge)?(?:pin|axle|shaft)(?![a-z])|销轴|铰链销|转轴|插销|销钉|^销$", label):
            return "pin"
        if re.search(r"hinge|铰链|合页|铰节|轴套", label):
            return "hinge"
        if re.search(r"(?<![a-z])(?:box)?(?:body|base|shell|tray)(?![a-z])|盒身|底盒|下盒|主盒|盒体|底壳|底座", label):
            return "body"
        if re.search(r"(?<![a-z])(?:box)?(?:lid|cover)(?:panel|plate)?(?![a-z])|盖", label):
            return "lid"


def _drawer_hinge_motion(panel, shafts, bodies):
    # Work in local coordinates. World bounds alone swap depth and thickness
    # as the lid passes vertical, and do not tell us which way to close it.
    dot, cross = rg.Vector3d.Multiply, rg.Vector3d.CrossProduct
    axis, center = None, None
    for shaft in shafts:
        if shaft.Faces.Count > 64:
            return
        found = False
        for face in shaft.Faces:
            ok, cylinder = face.TryGetCylinder()
            if not ok:
                continue
            found = True
            if axis is None:
                axis, center = cylinder.Axis, cylinder.Center
            elif (abs(dot(axis, cylinder.Axis)) < 0.999999
                  or cross(axis, cylinder.Center - center).Length > cylinder.Radius * 0.01):
                return
        if not found:
            return
    if axis is None:
        return

    def directions(brep):
        # Each planar face parallel to the hinge gives a possible radial
        # direction. Orient it from the hinge towards the part's centre.
        if brep.Faces.Count > 128:
            return
        offset = brep.GetBoundingBox(True).Center - center
        seen = []
        for face in brep.Faces:
            ok, plane = face.TryGetPlane()
            if not ok or abs(dot(plane.Normal, axis)) > 0.0001:
                continue
            radial = cross(plane.Normal, axis)
            if dot(radial, offset) < 0:
                radial.Reverse()
            if any(dot(other, radial) > 0.999999 for other in seen):
                continue
            if len(seen) >= 12:
                return
            seen.append(radial)
        for radial in seen:
            bounds = brep.GetBoundingBox(rg.Plane(center, axis, radial))
            if bounds.IsValid and abs(bounds.Min.Y) <= bounds.Diagonal.Y * 0.15:
                yield radial, bounds

    panels = [(r, b) for r, b in directions(panel)
              if b.Diagonal.Z < 0.25 * min(b.Diagonal.X, b.Diagonal.Y)
              and abs(b.Center.Z) < 0.15 * b.Diagonal.Y]
    if len(panels) != 1:
        return
    current, lid = panels[0]
    width, depth = lid.Diagonal.X, lid.Diagonal.Y
    local = rg.Plane(center, axis, current)
    rods = [part.GetBoundingBox(local) for part in shafts]
    if (any(not b.IsValid or b.Max.X <= lid.Min.X or b.Min.X >= lid.Max.X for b in rods)
            or max(b.Max.X for b in rods) - min(b.Min.X for b in rods) < width * 0.15):
        return
    match = None
    for body in bodies:
        for closed, bounds in directions(body):
            size = bounds.Diagonal
            if not (0.75 * width <= size.X <= 1.25 * width and 0.75 * depth <= size.Y <= 1.25 * depth
                    and abs(bounds.Center.X - lid.Center.X) < width * 0.15
                    and abs(bounds.Center.Z) > size.Z * 0.25
                    and abs(abs(bounds.Center.Z) - size.Z * 0.5) < depth * 0.15):
                continue
            if match is not None:
                return  # Multiple plausible closed poses or box bodies.
            # In this frame the box occupies one side of the opening plane.
            # Swing away from it when closed, or undo the actual measured tilt.
            sign = -math.copysign(1.0, bounds.Center.Z)
            tilt = math.atan2(dot(axis, cross(closed, current)), dot(closed, current))
            if -0.02 <= sign * tilt <= math.radians(170):
                angle = sign * math.pi * 0.48 - tilt if abs(tilt) < 0.4 else -tilt
                match = axis, center, angle
    return match


def _drawer_replay(doc, animate):
    view = doc.Views.ActiveView
    vp = view.ActiveViewport
    serial, viewport_id = doc.RuntimeSerialNumber, vp.Id
    settings = Rhino.DocObjects.ObjectEnumeratorSettings()
    settings.ViewportFilter = vp
    settings.VisibleFilter = True
    settings.LockedObjects = True
    settings.ReferenceObjects = False
    settings.IncludeLights = False
    parts = []
    for obj in doc.Objects.GetObjectList(settings):
        if obj.IsHidden or not obj.Attributes.Visible or obj.Geometry is None:
            continue
        if len(parts) >= 5000:
            raise ValueError("Too many visible objects for a bounded replay.")
        box = obj.Geometry.GetBoundingBox(False)
        if box.IsValid:
            parts.append((obj, box))
    parts.sort(key=lambda pair: pair[0].RuntimeSerialNumber)

    # A display sequence, never a reconstruction of undo history.
    groups, lids, pins, hinges, bodies, others = {}, [], [], [], [], []
    scene = rg.BoundingBox.Empty
    for obj, box in parts:
        scene.Union(box)
        layer = doc.Layers[obj.Attributes.LayerIndex]
        name = str(obj.Name or "").strip().lower()
        label = _drawer_part_role(name, str(layer.Name or ""))
        if label == "pin":
            pins.append(obj)
            role = 1
        elif label == "hinge":
            hinges.append(obj)
            role = 1
        elif label == "lid":
            lids.append(obj)
            role = 2
        else:
            (bodies if label == "body" else others).append(obj)
            role = 0
        key = (role, layer.Index, re.sub(r"[-_ .]\d+$", "", name))
        groups.setdefault(key, []).append(obj.RuntimeSerialNumber)
    stages = [groups[key] for key in sorted(groups, key=lambda key: key[0])]
    if len(stages) == 1:
        stages = [[number] for number in stages[0]]
    count = min(8, len(stages))
    report = dict(objectCount=len(parts), stageCount=count, animated=False, restored=True, frames=0)
    if count < 2:
        return report

    def rotation():
        shafts, bases = pins or hinges, bodies or others
        if (not animate or len(lids) != 1 or len(pins) > 1
                or not 1 <= len(shafts) <= 12 or not 1 <= len(bases) <= 8):
            return
        converted = []

        def brep(obj):
            geo = obj.Geometry
            if isinstance(geo, rg.Brep):
                return geo
            if isinstance(geo, rg.Extrusion):
                part = geo.ToBrep(True)
                if part is not None:
                    converted.append(part)
                    return part

        try:
            panel = brep(lids[0])
            rods, shells = list(map(brep, shafts)), list(map(brep, bases))
            if panel is None or any(g is None for g in rods + shells):
                return
            swing = _drawer_hinge_motion(panel, rods, shells)
            if swing:
                copy = panel.DuplicateBrep()
                if copy is not None:
                    return (lids[0].RuntimeSerialNumber, copy) + swing
        finally:
            for part in converted:
                part.Dispose()

    class Replay(Rhino.Display.DisplayConduit):
        def __init__(self):
            super().__init__()
            self.hidden = {obj.RuntimeSerialNumber for obj, _ in parts}
            self.panel = None
            self.capturing = False
            self.drawn = False

        def matches(self, event):
            return (event.RhinoDoc is not None and event.RhinoDoc.RuntimeSerialNumber == serial
                    and event.Viewport is not None and (event.Viewport.Id == viewport_id or self.capturing))

        def ObjectCulling(self, event):
            if self.matches(event) and event.RhinoObjectSerialNumber in self.hidden:
                event.CullObject = True

        def PostDrawObjects(self, event):
            if not self.matches(event):
                return
            if self.panel is not None:
                event.Display.DrawBrepShaded(self.panel, surface)
                event.Display.DrawBrepWires(self.panel, Color.DimGray)
            self.drawn = True

    demo = Replay()
    camera, target = vp.CameraLocation, vp.CameraTarget
    direction, up = vp.CameraDirection, vp.CameraUp
    epsilon = max(1.0, camera.DistanceTo(target)) * 1e-7
    projection = Rhino.DocObjects.ViewportInfo(vp)
    surface = Rhino.Display.DisplayMaterial(Color.Wheat)
    motion = None
    framed = False
    try:
        motion = rotation()
        if animate and not motion:
            return report
        if motion:
            number, source, axis, center, angle = motion
            # Frame the full arc without moving any document object.
            for fraction in (0.5, 1.0):
                scene.Union(source.GetBoundingBox(rg.Transform.Rotation(angle * fraction, axis, center)))
        if not __DRAWER_RECORD__ and not view.Floating:
            # A minimized Rhino window may accept focus but never paint.
            # Only explicit live playback presents the bound document.
            from Eto.Forms import WindowState
            window = Rhino.UI.RhinoEtoApp.MainWindowForDocument(doc)
            if window is not None and window.WindowState == WindowState.Minimized:
                window.WindowState = WindowState.Normal
            Rhino.RhinoApp.SetFocusToMainWindow(doc)
            Rhino.RhinoApp.Wait()
            if doc.Views.ActiveView is None or doc.Views.ActiveView.ActiveViewport.Id != viewport_id:
                raise RuntimeError("Replay stopped because the viewport changed.")
        framed = True
        vp.ZoomBoundingBox(scene)
        demo.Enabled = True
        view.Redraw()
        Rhino.RhinoApp.Wait()
        started = time.monotonic()

        images = []
        if __DRAWER_RECORD__:
            from System import Convert
            from System.Drawing import Size
            from System.Drawing.Imaging import ImageFormat
            from System.IO import MemoryStream
            report["images"] = images

        def frame(until):
            demo.drawn = False
            view.Redraw()
            while True:
                Rhino.RhinoApp.Wait()
                if doc.Views.ActiveView is None or doc.Views.ActiveView.ActiveViewport.Id != viewport_id:
                    raise RuntimeError("Replay stopped because the viewport changed.")
                elapsed = time.monotonic() - started
                if elapsed > (45.0 if __DRAWER_RECORD__ else 18.0):
                    raise RuntimeError("Replay exceeded the display time limit.")
                if __DRAWER_RECORD__ or (elapsed >= until and (demo.drawn or elapsed >= until + 0.5)):
                    break
                time.sleep(0.025)
            if not __DRAWER_RECORD__ and not demo.drawn:
                raise RuntimeError("The bound viewport did not draw the replay.")
            if __DRAWER_RECORD__:
                demo.drawn = False
                # Native bitmap capture may use a temporary viewport identifier.
                demo.capturing = True
                try:
                    bitmap = view.CaptureToBitmap(Size(960, 600), vp.DisplayMode)
                finally:
                    demo.capturing = False
                stream = MemoryStream()
                try:
                    if not demo.drawn or bitmap is None:
                        raise RuntimeError("Rhino did not capture the bound display.")
                    bitmap.Save(stream, ImageFormat.Jpeg)
                    images.append(Convert.ToBase64String(stream.ToArray()))
                    if sum(map(len, images)) > 6 * 1024 * 1024:
                        raise RuntimeError("Viewport image budget exceeded.")
                finally:
                    stream.Dispose()
                    if bitmap is not None:
                        bitmap.Dispose()
            report["frames"] += 1

        if not motion:
            for i in range(count):
                for group in stages[i * len(stages) // count:(i + 1) * len(stages) // count]:
                    demo.hidden.difference_update(group)
                frame(6.0 * (i + 1) / count)
        if motion:
            demo.hidden = {number}
            for i in range(61):
                tilt = angle * (0.5 - 0.5 * math.cos(math.tau * i / 60))
                panel = source.DuplicateBrep()
                try:
                    if not panel.Transform(rg.Transform.Rotation(tilt, axis, center)):
                        raise RuntimeError("The preview copy could not be rotated.")
                    demo.panel = panel
                    frame((i + 1) / 12.0)
                finally:
                    demo.panel = None
                    panel.Dispose()
            report["animated"] = True
    finally:
        try:
            demo.Enabled = False
        finally:
            try:
                if framed:
                    restored = vp.SetViewProjection(projection, True)
                    # Rhino's projection can preserve the direction but change
                    # the target distance. Restore the original focus as well.
                    if not restored or not target.EpsilonEquals(vp.CameraTarget, epsilon):
                        vp.SetCameraTarget(target, False)
                        restored = vp.SetViewProjection(projection, False)
                view.Redraw()
                Rhino.RhinoApp.Wait()
            finally:
                if motion:
                    source.Dispose()
                surface.Dispose()
    report["restored"] = (restored and not demo.Enabled and vp.Id == viewport_id
                          and camera.EpsilonEquals(vp.CameraLocation, epsilon)
                          and direction.EpsilonEquals(vp.CameraDirection, 1e-7)
                          and up.EpsilonEquals(vp.CameraUp, 1e-7)
                          and target.EpsilonEquals(vp.CameraTarget, epsilon))
    return report


print("DRAWER_PROCESS_REPLAY_V1 " + json.dumps(_drawer_replay(__rhino_doc__, __DRAWER_ANIMATE__)))
