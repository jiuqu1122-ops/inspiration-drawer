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
        if re.search(r"(?<![a-z])(?:box)?(?:lid|cover)(?:panel|plate)?(?![a-z])", label):
            return "lid"
        if re.search(r"(?<![a-z])(?:box)?(?:body|base|shell|tray)(?![a-z])|盒身|底盒|下盒|主盒|盒体|底壳|底座", label):
            return "body"
        if "盖" in label:
            return "lid"


def _drawer_hinge_motion(panel, shafts, bodies, with_frames=False):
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
    for body_index, body in enumerate(bodies):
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
                if with_frames:
                    match += current, closed, body_index
    return match


def _drawer_assembly_motion(lids, pins, hinges, bases):
    # Every item is (document serial, layer index, Brep). Only combine
    # detached display copies. Layer membership alone is not a rigid joint.
    if (not 1 <= len(lids) <= 8 or len(pins) > 1 or len(hinges) > 16
            or not 1 <= len(bases) <= 16):
        return
    rods = [geo for _, _, geo in pins]
    leaves = []
    for item in hinges:
        geo = item[2]
        if geo.Faces.Count > 64:
            return
        if any(face.TryGetCylinder()[0] for face in geo.Faces):
            rods.append(geo)
        elif all(face.TryGetPlane()[0] for face in geo.Faces):
            leaves.append(item)
        else:
            return
    if not 1 <= len(rods) <= 12:
        return
    groups = {}
    for _, layer, geo in bases:
        groups.setdefault(layer, []).append(geo)

    def touch(a, b, eps):
        return all(max(lo, low) <= min(hi, high) + eps for lo, low, hi, high in (
            (a.Min.X, b.Min.X, a.Max.X, b.Max.X),
            (a.Min.Y, b.Min.Y, a.Max.Y, b.Max.Y),
            (a.Min.Z, b.Min.Z, a.Max.Z, b.Max.Z)))

    def connected(boxes, eps):
        # A floor and separate walls can share edges, as can stacked
        # lid panels. Reject isolated solids and coincident duplicates.
        links = [set() for _ in boxes]
        for i, a in enumerate(boxes):
            if not a.IsValid:
                return False
            for j, b in enumerate(boxes[:i]):
                if a.Min.DistanceTo(b.Min) <= eps and a.Max.DistanceTo(b.Max) <= eps:
                    return False
                if touch(a, b, eps):
                    links[i].add(j)
                    links[j].add(i)
        seen, todo = set(), [0]
        while todo:
            i = todo.pop()
            if i not in seen:
                seen.add(i)
                todo.extend(links[i] - seen)
        return len(seen) == len(boxes)

    temporary = []

    def combine(parts):
        if sum(part.Faces.Count for part in parts) > 128:
            return
        joined = parts[0].DuplicateBrep()
        if joined is not None:
            temporary.append(joined)
            for part in parts[1:]:
                joined.Append(part)
            return joined

    try:
        panel = combine([geo for _, _, geo in lids])
        if panel is None:
            return
        shells = [parts[0] if len(parts) == 1 else combine(parts) for parts in groups.values()]
        if any(part is None for part in shells):
            return
        pose = _drawer_hinge_motion(panel, rods, shells, with_frames=True)
        if pose is None:
            return
        axis, center, angle, current, closed, shell_index = pose
        moving_frame = rg.Plane(center, axis, current)
        fixed_frame = rg.Plane(center, axis, closed)
        bounds = panel.GetBoundingBox(moving_frame)
        width, depth = bounds.Diagonal.X, bounds.Diagonal.Y
        eps = max(width, depth) * 1e-5
        fixed_parts = list(groups.values())[shell_index]
        if not connected([g.GetBoundingBox(fixed_frame) for g in fixed_parts], eps):
            return
        panels = [g.GetBoundingBox(moving_frame) for _, _, g in lids]
        # One plate must span the full cover. Two independent half-lids,
        # or a part in a separate pose, are not a single moving assembly.
        if (not connected(panels, eps) or not any(
                b.Diagonal.X >= width - eps and b.Diagonal.Y >= depth - eps for b in panels)):
            return
        moving = {serial for serial, _, _ in lids}

        def aligned_leaf(geo, frame):
            b = geo.GetBoundingBox(frame)
            spans = b.Diagonal
            return (b.IsValid and b.Min.X >= bounds.Min.X - eps and b.Max.X <= bounds.Max.X + eps
                    and abs(b.Center.Y) <= depth * 0.2 and abs(b.Center.Z) <= depth * 0.15
                    and spans.Z < 0.7 * min(spans.X, spans.Y)
                    and any(ok and abs(rg.Vector3d.Multiply(plane.Normal, frame.Normal)) > 0.999999
                            for ok, plane in (face.TryGetPlane() for face in geo.Faces)))

        # A planar tab can only be a leaf if it reaches a verified barrel.
        barrels = [rod.GetBoundingBox(moving_frame) for rod in rods]
        for serial, _, geo in leaves:
            leaf = geo.GetBoundingBox(moving_frame)
            if not any(touch(leaf, barrel, eps) for barrel in barrels):
                return
            mobile = aligned_leaf(geo, moving_frame)
            fixed = aligned_leaf(geo, fixed_frame)
            if mobile == fixed:
                return  # No reliable distinction, e.g. two parallel hinge leaves.
            if mobile:
                if panel.Faces.Count + geo.Faces.Count > 128:
                    return
                moving.add(serial)
                panel.Append(geo)
        if not panel.IsValid:
            return
        temporary.remove(panel)
        return moving, panel, axis, center, angle
    finally:
        for part in temporary:
            if hasattr(part, "Dispose"):
                part.Dispose()


def _drawer_exploded_plan(items, scene, direction, up):
    # A rigid group can span layers. Otherwise use the layer, component role
    # and spatial contact; a differently named wall is still part of its shell.
    length = scene.Diagonal.Length
    if len(items) < 2 or length <= 0:
        return []
    right = rg.Vector3d.CrossProduct(direction, up)
    vertical = rg.Vector3d.CrossProduct(right, direction)
    if not right.Unitize() or not vertical.Unitize():
        return []
    parents = list(range(len(items)))

    def root(i):
        while parents[i] != i:
            parents[i] = parents[parents[i]]
            i = parents[i]
        return i

    def join(i, j):
        parents[root(i)] = root(j)

    def near(a, b):
        gap = length * 0.012
        return (a.Min.X <= b.Max.X + gap and b.Min.X <= a.Max.X + gap
                and a.Min.Y <= b.Max.Y + gap and b.Min.Y <= a.Max.Y + gap
                and a.Min.Z <= b.Max.Z + gap and b.Min.Z <= a.Max.Z + gap)

    explicit, layers = {}, {}
    for i, (_, box, layer, role, memberships) in enumerate(items):
        if memberships:
            for group in memberships:
                join(i, explicit.setdefault(group, i))
        else:
            key = "joint" if role in ("pin", "hinge") else (layer, role == "lid")
            layers.setdefault(key, []).append(i)
    for key, indices in layers.items():
        # Bound the contact search for very dense layers.
        if key == "joint" or len(indices) > 128:
            for i in indices:
                join(i, indices[0])
        else:
            for k, i in enumerate(indices):
                for j in indices[:k]:
                    a, b = items[i][1], items[j][1]
                    if root(i) != root(j) and (near(a, b) or a.Diagonal.EpsilonEquals(b.Diagonal, length * 1e-6)):
                        join(i, j)
    clusters = {}
    for i in range(len(items)):
        clusters.setdefault(root(i), []).append(i)
    groups = list(clusters.values())
    if len(groups) == 1 and not explicit:
        # A single generic layer with touching pieces has no assembly tree.
        # Divide at the largest separation of centres along the widest axis.
        centers = [item[1].Center for item in items]
        positions = max(([getattr(p, axis) for p in centers] for axis in "XYZ"),
                        key=lambda values: max(values) - min(values))
        order = sorted(groups[0], key=positions.__getitem__)
        split = max(range(1, len(order)), key=lambda i: positions[order[i]] - positions[order[i - 1]])
        groups = [order[:split], order[split:]]

    def bounds(indices):
        box = rg.BoundingBox.Empty
        for i in indices:
            box.Union(items[i][1])
        return box

    def projection(indices):
        offset = bounds(indices).Center - scene.Center
        return rg.Vector3d.Multiply(offset, right), rg.Vector3d.Multiply(offset, vertical)

    if len(groups) > 8:
        # Pack neighbouring groups into at most eight steps, never split a group.
        groups.sort(key=lambda g: math.atan2(*reversed(projection(g))))
        groups = [[n for group in groups[i * len(groups) // 8:(i + 1) * len(groups) // 8]
                   for n in group] for i in range(8)]
    priority = {"body": 0, "hinge": 2, "pin": 2, "lid": 3}
    groups.sort(key=lambda g: (min(priority.get(items[i][3], 1) for i in g), -bounds(g).Diagonal.Length))
    # Spread groups along distinct viewport directions, including in top and
    # side views where a uniform world-Z translation can be invisible.
    slots = [(math.cos(i * math.pi / 4), math.sin(i * math.pi / 4)) for i in range(8)]
    plan = [None] * len(groups)
    placed = []
    for index in sorted(range(len(groups)), key=lambda i: -bounds(groups[i]).Diagonal.Length):
        group = groups[index]
        x, y = projection(group)
        spread = length * (0.16 if index == 0 else 0.32)

        def clearance(slot):
            a, b = x + slot[0] * spread, y + slot[1] * spread
            gap = min((math.hypot(a - u, b - v) for u, v in placed), default=0)
            return gap + math.hypot(a, b)

        dx, dy = max(slots, key=clearance)
        slots.remove((dx, dy))
        placed.append((x + dx * spread, y + dy * spread))
        plan[index] = ([items[i][0] for i in group], (right * dx + vertical * dy) * spread)
    return plan


def _drawer_exploded_pose(plan, frame, arrivals):
    # Every floating group has a display copy. Once seated, its original
    # remains visible. Recompute from scratch so seeking backwards also works.
    step, tick = divmod(frame, 6)
    transforms = {}
    for index in range(step, len(plan)):
        numbers, shift = plan[index]
        if index == step:
            if tick == 5:
                continue
            shift = shift * (0.5 + 0.5 * math.cos(math.pi * tick / 5))
        transform = rg.Transform.Translation(shift)
        for number in numbers:
            if number in arrivals:
                transforms[number] = (arrivals[number], transform)
    return transforms


def _drawer_motion_groups(request, parts, scene):
    # Plan data refers only to objects already enumerated in the bound viewport.
    # No document edits, command strings or object lookups outside this set.
    if type(request) is not list or not 1 <= len(request) <= 6:
        raise ValueError("运动方案需要 1 至 6 个刚体组。")
    visible = {str(obj.Id).lower(): (obj.RuntimeSerialNumber, box) for obj, box in parts}
    used = set()
    groups = []
    limit = 4 * scene.Diagonal.Length if scene.IsValid else 0

    def number(value, maximum):
        return type(value) in (int, float) and abs(value) <= maximum and math.isfinite(value)

    def vector(values):
        if type(values) is not list or len(values) != 3 or not all(number(v, 1e9) for v in values):
            raise ValueError("运动方案的三维向量无效或超出范围。")
        return values

    for row in request:
        if type(row) is not dict or set(row) != {"ids", "move", "axis", "pivot", "degrees"}:
            raise ValueError("运动组字段不完整或含未知字段。")
        ids = row["ids"]
        if type(ids) is not list or not ids or len(ids) + len(used) > 128:
            raise ValueError("运动组需要指定对象，合计最多 128 件。")
        serials, bounds = [], rg.BoundingBox.Empty
        for value in ids:
            if type(value) is not str or not re.fullmatch(
                    r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", value):
                raise ValueError("运动对象 ID 格式无效。")
            key = value.lower()
            if key in used or key not in visible or key == "00000000-0000-0000-0000-000000000000":
                raise ValueError("运动对象重复、不可见或不在当前文档中。")
            used.add(key)
            serial, box = visible[key]
            serials.append(serial)
            bounds.Union(box)
        move = rg.Vector3d(*vector(row["move"]))
        axis = rg.Vector3d(*vector(row["axis"]))
        pivot = rg.Point3d(*vector(row["pivot"]))
        if not axis.Unitize() or move.Length > limit or not number(row["degrees"], 360):
            raise ValueError("运动轴无效、转角超过 360° 或位移超过模型对角线的四倍。")
        if not move.Length and not row["degrees"]:
            raise ValueError("每个运动组都必须指定位移或旋转。")
        groups.append((serials, move, axis, pivot, math.radians(row["degrees"]), bounds))
    return groups


def _drawer_motion_fraction(frame):
    # Mirrored frames must be bit-identical for the swept bounds and seeking.
    return 0.5 - 0.5 * math.cos(math.tau * min(frame, 60 - frame) / 60)


def _drawer_motion_transform(group, frame):
    _, move, axis, pivot, angle, _ = group
    fraction = _drawer_motion_fraction(frame)
    rotate = rg.Transform.Rotation(angle * fraction, axis, pivot)
    translate = rg.Transform.Translation(move * fraction)
    return rg.Transform.Multiply(translate, rotate)


def _drawer_motion_preview(groups, parts, scene, temporary):
    # Only detached geometry enters the display pipeline. A missing shape
    # invalidates the entire plan, so the other groups cannot drift on alone.
    objects = {obj.RuntimeSerialNumber: obj for obj, _ in parts}
    copies = {}
    for group in groups:
        for serial in group[0]:
            geo = objects[serial].Geometry
            if isinstance(geo, rg.Brep):
                shape = geo.DuplicateBrep()
            elif isinstance(geo, rg.Mesh):
                shape = geo.DuplicateMesh()
            elif isinstance(geo, rg.Extrusion):
                shape = geo.ToBrep(True)
            elif isinstance(geo, rg.Surface):
                shape = geo.ToBrep()
            elif isinstance(geo, rg.Curve):
                shape = geo.DuplicateCurve()
            else:
                raise ValueError("运动组中有无法在视口中复制显示的对象。")
            if shape is not None:
                temporary.append(shape)
            if shape is None or not shape.IsValid:
                raise ValueError("无法生成有效的运动显示副本。")
            copies[serial] = shape
        # The second half retraces these poses. Include the full swept bounds
        # even for an off-centre pivot or a full revolution.
        bounds = group[-1]
        for frame in range(1, 31):
            pose = rg.BoundingBox(bounds.Min, bounds.Max)
            if not pose.Transform(_drawer_motion_transform(group, frame)) or not pose.IsValid:
                raise ValueError("运动方案的空间范围无效。")
            scene.Union(pose)
    return copies


def _drawer_motion_pose(groups, copies, frame):
    drawing = []
    for group in groups:
        transform = _drawer_motion_transform(group, frame)
        drawing.extend((copies[n], transform) for n in group[0])
    return drawing


def _drawer_replay(doc, animate, player_key=None):
    request = globals().get("_drawer_motion_plan")
    if request is not None and not animate:
        raise ValueError("分步装配不接受运动方案。")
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
    components = []
    scene = rg.BoundingBox.Empty
    for obj, box in parts:
        scene.Union(box)
        if request is not None:
            continue
        layer = doc.Layers[obj.Attributes.LayerIndex]
        name = str(obj.Name or "").strip().lower()
        label = _drawer_part_role(name, str(layer.Name or ""))
        if not animate:
            components.append((obj.RuntimeSerialNumber, box, layer.Index, label, obj.Attributes.GetGroupList()))
            continue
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
    linked = None
    if request is not None:
        linked = _drawer_motion_groups(request, parts, scene)
        count = len(request)
    elif animate:
        count = min(8, len(parts) if len(groups) == 1 else len(groups))
    else:
        plan = _drawer_exploded_plan(components, scene, vp.CameraDirection, vp.CameraUp)
        count = len(plan)
    report = dict(objectCount=len(parts), stageCount=count, animated=False, restored=True, frames=0)
    if count < 2 and not linked:
        return report
    if __DRAWER_RECORD__ or player_key is not None:
        import hashlib
        visible_ids = "|".join(sorted(str(obj.Id).lower() for obj, _ in parts))
        model_key = hashlib.sha256(visible_ids.encode("ascii")).hexdigest()
        if player_key is not None and model_key != player_key:
            raise RuntimeError("请打开录制时的原始模型，并保持相同的零件可见性。")
        report["modelKey"] = model_key

    def rotation():
        bases = bodies or others
        if not animate or not lids or not (pins or hinges) or max(len(lids), len(hinges), len(pins), len(bases)) > 16:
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
            components = [[(obj.RuntimeSerialNumber, obj.Attributes.LayerIndex, brep(obj))
                           for obj in group] for group in (lids, pins, hinges, bases)]
            if any(geo is None for group in components for _, _, geo in group):
                return
            return _drawer_assembly_motion(*components)
        finally:
            for part in converted:
                part.Dispose()

    class Replay(Rhino.Display.DisplayConduit):
        def __init__(self):
            super().__init__()
            self.hidden = {obj.RuntimeSerialNumber for obj, _ in parts} if animate else set()
            self.panel = None
            self.arriving = []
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
            for shape, xform in self.arriving:
                event.Display.PushModelTransform(xform)
                try:
                    if isinstance(shape, rg.Mesh):
                        event.Display.DrawMeshShaded(shape, surface)
                    elif isinstance(shape, rg.Curve):
                        event.Display.DrawCurve(shape, Color.DimGray)
                    else:
                        event.Display.DrawBrepShaded(shape, surface)
                        event.Display.DrawBrepWires(shape, Color.DimGray)
                finally:
                    event.Display.PopModelTransform()
            self.drawn = True

    demo = Replay()
    camera, target = vp.CameraLocation, vp.CameraTarget
    direction, up = vp.CameraDirection, vp.CameraUp
    epsilon = max(1.0, camera.DistanceTo(target)) * 1e-7
    projection = Rhino.DocObjects.ViewportInfo(vp)
    surface = Rhino.Display.DisplayMaterial(Color.Wheat)
    motion = None
    framed = False
    temporary = []
    try:
        if linked:
            previews = _drawer_motion_preview(linked, parts, scene, temporary)
            demo.hidden = set(previews)
            demo.arriving = _drawer_motion_pose(linked, previews, 0)
        elif animate:
            motion = rotation()
            if not motion:
                return report
        if motion:
            moving, source, axis, center, angle = motion
            # Frame the full arc without moving any document object.
            for fraction in (0.5, 1.0):
                scene.Union(source.GetBoundingBox(rg.Transform.Rotation(angle * fraction, axis, center)))
        # Only preview geometry is transformed. Native objects retain their IDs.
        arrivals = {}

        def assembly_pose(i):
            floating = _drawer_exploded_pose(plan, i, arrivals)
            demo.hidden = set(floating)
            demo.arriving = list(floating.values())

        if not animate:
            offsets = {n: shift for group, shift in plan for n in group}
            for obj, box in parts:
                geo = obj.Geometry
                if isinstance(geo, rg.Extrusion):
                    try:
                        geo = geo.ToBrep(True)
                    except Exception:
                        continue  # Keep unsupported objects visible at their original positions.
                    if geo is not None:
                        temporary.append(geo)
                if isinstance(geo, (rg.Brep, rg.Mesh)) and geo.IsValid:
                    number = obj.RuntimeSerialNumber
                    arrivals[number] = geo
                    scene.Union(box.Min + offsets[number])
                    scene.Union(box.Max + offsets[number])
            # A stage with only unsupported geometry would be six static frames.
            plan = [(group, shift) for group, shift in plan if any(n in arrivals for n in group)]
            count = report["stageCount"] = len(plan)
            if count < 2:
                return report
            assembly_pose(0)
        if not __DRAWER_RECORD__ and player_key is None and not view.Floating:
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
            mode = vp.DisplayMode
            if mode.EnglishName == "Wireframe":
                modes = Rhino.Display.DisplayModeDescription.GetDisplayModes()
                mode = next((m for m in modes if m.EnglishName == "Shaded"), mode)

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
                    bitmap = view.CaptureToBitmap(Size(960, 600), mode)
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

        # Seekable poses, evaluated from the original geometry at every tick.
        # The standalone player and the recorded clip share this timeline.
        total = 61 if animate else count * 6

        def pose(i):
            if (doc.Views.ActiveView is None or doc.Views.ActiveView.ActiveViewport.Id != viewport_id
                    or doc.RuntimeSerialNumber != serial):
                raise RuntimeError("Rhino viewport changed.")
            if linked:
                demo.arriving = _drawer_motion_pose(linked, previews, i)
                desc = "联动演示   ·   %d 组   ·   行程 %.0f%%" % (len(linked), 100 * _drawer_motion_fraction(i))
            elif motion:
                demo.hidden = moving
                tilt = angle * _drawer_motion_fraction(i)
                if demo.panel is not None:
                    demo.panel.Dispose()
                demo.panel = source.DuplicateBrep()
                if not demo.panel.Transform(rg.Transform.Rotation(tilt, axis, center)):
                    raise RuntimeError("The preview copy could not be rotated.")
                desc = "旋转演示   ·   相对初始位置 %.1f°" % abs(math.degrees(tilt))
            else:
                assembly_pose(i)
                desc = "分步装配   ·   %02d / %02d" % (i // 6 + 1, count)
            if player_key is not None:
                view.Redraw()
                report["frames"] += 1
            return desc

        if player_key is not None:
            _drawer_controls(doc, animate, count, pose)
        else:
            for i in range(total):
                pose(i)
                frame((i + 1) / 12.0 if animate else 6.0 * (i + 1) / total)
                # Live assembly reports completed steps, not intermediate redraws.
                if animate or __DRAWER_RECORD__ or i % 6 == 5:
                    report["frames"] += 1
        report["animated"] = bool(animate)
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
                if demo.panel is not None:
                    demo.panel.Dispose()
                for shape in temporary:
                    shape.Dispose()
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
