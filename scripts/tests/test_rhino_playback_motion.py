"""Offline checks for the native replay script, with no Rhino process or document.

Run with python -B scripts/tests/test_rhino_playback_motion.py
"""
import ast
import math
from pathlib import Path
import re
import unittest
from types import SimpleNamespace
from unittest.mock import patch

try:
    import rhino3dm as rg
except ImportError:
    rg = None


def load_motion_helpers():
    path = Path(__file__).resolve().parents[2] / "src-tauri/harness-host/features/rhino-native-playback.py"
    tree = ast.parse(path.read_text(encoding="utf-8"))
    # Load just the geometry functions. Rhino display imports and the script
    # entry point require a full interactive Rhino process.
    tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef)]
    scope = dict(math=math, rg=rg, re=re)
    exec(compile(tree, str(path), "exec"), scope)
    return scope


helpers = load_motion_helpers()
role, motion, assembly = (helpers[name] for name in ("_drawer_part_role", "_drawer_hinge_motion", "_drawer_assembly_motion"))
exploded_plan, exploded_pose = helpers["_drawer_exploded_plan"], helpers["_drawer_exploded_pose"]
motion_groups, motion_pose = helpers["_drawer_motion_groups"], helpers["_drawer_motion_pose"]
motion_preview, replay = helpers["_drawer_motion_preview"], helpers["_drawer_replay"]


class PartLabels(unittest.TestCase):
    def test_labels_and_layer_fallback(self):
        self.assertEqual(role("翻盖盒-盒身", ""), "body")
        self.assertEqual(role("翻盖盒-上盖", ""), "lid")
        self.assertEqual(role("上盖铰链", ""), "hinge")
        self.assertEqual(role("铰链销轴", ""), "pin")
        self.assertEqual(role("part-01", "BoxLid"), "lid")
        self.assertEqual(role("lid_shell", "Exterior"), "lid")
        self.assertEqual(role("cover - shell", "Parts"), "lid")
        self.assertEqual(role("hinge_lid", "盖板"), "hinge")
        self.assertEqual(role("", "HingePin"), "pin")
        self.assertIsNone(role("open tab", "翻盖盒"))


@unittest.skipUnless(rg, "Requires rhino3dm")
class ExplodedSteps(unittest.TestCase):
    @staticmethod
    def part(serial, layer, low, high, label=None, groups=()):
        box = rg.BoundingBox(rg.Point3d(*low), rg.Point3d(*high))
        return serial, box, layer, label, groups

    def plan(self, items, direction=None):
        scene = rg.BoundingBox.Empty
        for _, box, *_ in items:
            scene.Union(box)
        return exploded_plan(items, scene, direction or -rg.Vector3d.ZAxis, rg.Vector3d.YAxis)

    def test_contact_layers_roles_and_native_groups_define_rigid_steps(self):
        items = [
            self.part(1, 10, (0, 0, 0), (80, 40, 2), "body"),
            self.part(2, 10, (0, 0, 2), (80, 2, 20), "body"),
            self.part(3, 11, (1, 1, 3), (79, 39, 6), "body"),
            self.part(4, 11, (39, 1, 6), (41, 39, 18)),
            self.part(5, 12, (0, 0, 20), (80, 40, 22), "lid"),
            self.part(6, 12, (2, 2, 19), (78, 38, 20), "lid"),
            self.part(7, 13, (0, 40, 19), (5, 42, 21), "hinge"),
            self.part(8, 14, (1, 40, 19), (77, 41, 20), "pin"),
            self.part(9, 15, (0, 0, -1), (3, 3, 0), groups=(10,)),
            self.part(10, 16, (70, 0, -1), (73, 3, 0), groups=(10, 11)),
            self.part(11, 16, (70, 5, -1), (73, 8, 0), groups=(11,)),
            self.part(12, 16, (40, 0, 2), (46, 2, 6)),
        ]
        for direction in [-rg.Vector3d.ZAxis, rg.Vector3d.XAxis, rg.Vector3d(-3, 7, -5)]:
            plan = self.plan(items, direction)
            self.assertCountEqual([ids for ids, _ in plan], [[1, 2], [3, 4], [5, 6], [7, 8], [9, 10, 11], [12]])
            self.assertEqual(plan[0][0], [1, 2])
            self.assertEqual(plan[-1][0], [5, 6])
            for _, shift in plan:
                self.assertGreater(shift.Length, 0)
                self.assertAlmostEqual(rg.Vector3d.Multiply(direction, shift), 0)

    def test_every_frame_keeps_all_parts_and_seeking_does_not_move_source_geometry(self):
        items = [
            self.part(1, 1, (0, 0, 0), (36, 20, 3)),
            self.part(2, 1, (0, 0, 3), (3, 20, 12)),
            self.part(3, 2, (4, 2, 4), (30, 18, 9)),
            self.part(4, 3, (0, 0, 12), (36, 20, 15)),
            self.part(5, 3, (0, 0, 12), (4, 4, 15)),  # cannot be drawn as a preview
        ]
        plan = self.plan(items)
        self.assertEqual(len(plan), 3)
        parts = {n: box.ToBrep() for n, box, *_ in items if n != 5}
        original = [part.DuplicateVertices() for part in parts.values()]
        for frame in [*range(18), 0, 17, 10, 2]:
            floating = exploded_pose(plan, frame, parts)
            step, tick = divmod(frame, 6)
            seated = {n for ids, _ in plan[:(frame + 1) // 6] for n in ids}
            # The conduit culls exactly these IDs, drawing a copy of each.
            self.assertEqual(set(floating), set(parts) - seated)
            self.assertNotIn(5, floating)
            for index, (ids, shift) in enumerate(plan):
                if index < step or (index == step and tick == 5):
                    continue
                fraction = (1 + math.cos(math.pi * tick / 5)) / 2 if index == step else 1
                for n in ids:
                    if n in parts:
                        geo, xf = floating[n]
                        self.assertIs(geo, parts[n])
                        actual = rg.Vector3d(xf.M03, xf.M13, xf.M23)
                        self.assertTrue(actual.EpsilonEquals(shift * fraction, 1e-7))
        self.assertEqual([part.DuplicateVertices() for part in parts.values()], original)

    def test_single_layer_fallback_and_eight_step_limit_preserve_group_membership(self):
        pieces = [self.part(i, 1, (i, 0, 0), (i + 1, 1, 1)) for i in range(4)]
        self.assertEqual(len(self.plan(pieces)), 2)
        rigid = [(*piece[:-1], (1,)) for piece in pieces]
        self.assertEqual(len(self.plan(rigid)), 1)
        many = [self.part(i, i, (i, 0, 0), (i + 1, 1, 1), groups=(i // 2,)) for i in range(32)]
        plan = self.plan(many)
        self.assertEqual(len(plan), 8)
        self.assertCountEqual([n for ids, _ in plan for n in ids], range(32))
        for ids, _ in plan:
            self.assertTrue(all(n ^ 1 in ids for n in ids))


@unittest.skipUnless(rg, "Requires rhino3dm")
class LinkedMotion(unittest.TestCase):
    def setUp(self):
        # A two-jaw gripper, an indicator arm on an eccentric shaft and a fixed rail.
        self.parts = []
        self.scene = rg.BoundingBox.Empty
        for serial, x in enumerate((-12, 12, 8, 9, 0)):
            bounds = rg.BoundingBox(rg.Point3d(x, 1, -1), rg.Point3d(x + 1, 3, 1))
            obj = SimpleNamespace(RuntimeSerialNumber=serial, Geometry=bounds.ToBrep(),
                                  Id="abcdef00-0000-0000-0000-%012d" % serial)
            self.scene.Union(bounds)
            self.parts.append((obj, bounds))
        self.ids = [obj.Id for obj, _ in self.parts]
        self.request = [
            dict(ids=[self.ids[0]], move=[7, 0, 0], axis=[0, 0, 1], pivot=[0, 0, 0], degrees=0),
            dict(ids=[self.ids[1]], move=[-7, 0, 0], axis=[0, 0, 1], pivot=[0, 0, 0], degrees=0),
            dict(ids=[self.ids[2].upper(), self.ids[3]], move=[0, 3, 0],
                 axis=[0, 0, 5], pivot=[3, 1, 0], degrees=-90),
        ]

    def test_gripper_and_indicator_move_together_from_detached_geometry(self):
        original = [obj.Geometry.DuplicateVertices() for obj, _ in self.parts]
        groups = motion_groups(self.request, self.parts, self.scene)
        temporary = []
        copies = motion_preview(groups, self.parts, self.scene, temporary)
        self.assertEqual(set(copies), {0, 1, 2, 3})
        self.assertEqual(len(temporary), 4)
        for i, shape in copies.items():
            self.assertIsNot(shape, self.parts[i][0].Geometry)
        for frame in [*range(61), 30, 12, 0]:
            poses = motion_pose(groups, copies, frame)
            self.assertEqual(len(poses), 4)
            fraction = (1 - math.cos(math.tau * frame / 60)) / 2
            self.assertAlmostEqual(poses[0][1].M03, 7 * fraction)
            self.assertAlmostEqual(poses[1][1].M03, -7 * fraction)
            self.assertIs(poses[2][1], poses[3][1])
            # Rotate around the actual offset first, then translate in world space.
            tip = rg.Point3d(8, 1, 0)
            tip.Transform(poses[2][1])
            self.assertAlmostEqual(tip.X, 3 + 5 * math.cos(-math.pi / 2 * fraction))
            self.assertAlmostEqual(tip.Y, 1 + 5 * math.sin(-math.pi / 2 * fraction) + 3 * fraction)
            for shape, xf in poses:
                box = shape.GetBoundingBox(False)
                self.assertTrue(box.Transform(xf))
                self.assertTrue(self.scene.Contains(box.Min, False))
                self.assertTrue(self.scene.Contains(box.Max, False))
        self.assertEqual([obj.Geometry.DuplicateVertices() for obj, _ in self.parts], original)

    def test_one_rotor_full_revolution_and_rejection_of_any_stationary_group(self):
        row = dict(self.request[0], degrees=360, move=[0, 0, 0])
        groups = motion_groups([row], self.parts[:1], self.parts[0][1])
        self.assertEqual(len(groups), 1)
        static = dict(self.request[1], move=[0, 0, 0])
        with self.assertRaises(ValueError):
            motion_groups([row, static], self.parts, self.scene)
        preview = motion_preview(groups, self.parts[:1], self.scene, [])
        _, xf = motion_pose(groups, preview, 15)[0]
        self.assertAlmostEqual(xf.M00, -1)
        self.assertLess(self.scene.Min.Y, -10)
        self.assertGreater(self.scene.Max.Y, 10)

    def test_invalid_or_invisible_targets_and_out_of_range_plans_are_rejected(self):
        row = self.request[0]
        for request in [
            None, [], {}, [None], [row] * 7, [dict(row, extra=True)],
            *[{k: v for k, v in row.items() if k != key} for key in row],
            [row, dict(row, ids=[self.ids[0].upper()])],
            *[[dict(row, ids=value)] for value in [
                [], None, self.ids[0], [4], [self.ids[0]] * 129, [self.ids[1], self.ids[1]],
                ["00000000-0000-0000-0000-000000000000"], [self.ids[0] + "x"],
                ["12345678-0000-0000-0000-123456789abc"]]],
            *[[dict(row, **{key: value})] for key in ("move", "axis", "pivot")
              for value in (None, [1, 2], [1, 2, 3, 4], [1, 0, True], [math.nan, 0, 1],
                            ["0", 1, 0], [0, 1e9 + 1, 0], [math.inf, 0, 0])],
            *[[dict(row, degrees=value)] for value in (-361, 361, False, "90", math.inf, math.nan)],
            [dict(row, axis=[0, 0, 0])], [dict(row, move=[0, 0, 0])],
            [dict(row, move=[80, 80, 0])],  # length exceeds 4x the model diagonal
        ]:
            with self.subTest(request=request), self.assertRaises(ValueError):
                motion_groups(request, self.parts, self.scene)
        with self.assertRaises(ValueError):
            motion_groups(self.request, self.parts[1:], self.scene)
        with patch.dict(replay.__globals__, _drawer_motion_plan=self.request), self.assertRaises(ValueError):
            replay(None, False)


@unittest.skipUnless(rg and hasattr(rg.BrepFace, "TryGetPlane"),
                     "Requires rhino3dm with plane and cylinder recognition")
class LidMotion(unittest.TestCase):
    @staticmethod
    def box(low, high):
        return rg.Brep.CreateFromBox(rg.BoundingBox(rg.Point3d(*low), rg.Point3d(*high)))

    @staticmethod
    def pin(start=5, end=155, y=102):
        plane = rg.Plane(rg.Point3d(start, y, 50), rg.Vector3d.XAxis)
        return rg.Cylinder(rg.Circle(plane, 2), end - start).ToBrep(True, True)

    def setUp(self):
        self.body = self.box((0, 0, 0), (160, 100, 50))
        self.lid = self.box((0, 0, 50.5), (160, 100, 54.5))
        self.origin = rg.Point3d(0, 102, 50)

    def opened(self, degrees):
        panel = self.lid.DuplicateBrep()
        panel.Rotate(math.radians(-degrees), rg.Vector3d.XAxis, self.origin)
        return panel

    def test_closed_opens_away_from_base(self):
        axis, _, angle = motion(self.lid, [self.pin()], [self.body])
        self.assertLess(axis.X * angle, -1)

    def test_open_and_vertical_poses_return_to_exact_closed_geometry(self):
        for angle in (35, 90, 105, 145):
            with self.subTest(angle=angle):
                panel = self.opened(angle)
                original = panel.DuplicateVertices()
                axis, center, tilt = motion(panel, [self.pin()], [self.body])
                self.assertAlmostEqual(axis.X * tilt, math.radians(angle))
                preview = panel.DuplicateBrep()
                preview.Rotate(tilt, axis, center)
                for a, b in zip(preview.DuplicateVertices(), self.lid.DuplicateVertices()):
                    self.assertLess(a.DistanceTo(b), 1e-6)
                self.assertEqual(panel.DuplicateVertices(), original)

    def test_rotated_assembly_with_three_coaxial_hinges(self):
        panel = self.opened(105)
        rods = [self.pin(5, 50), self.pin(51, 109), self.pin(110, 155)]
        for part in [panel, self.body, *rods]:
            part.Rotate(0.53, rg.Vector3d.ZAxis, rg.Point3d.Origin)
        _, _, tilt = motion(panel, rods, [self.body])
        self.assertAlmostEqual(abs(tilt), math.radians(105))

    def test_single_plate_uses_a_detached_display_copy(self):
        ids, display, axis, _, angle = assembly(
            [(1, 0, self.lid)], [(2, 1, self.pin())], [], [(3, 0, self.body)])
        self.assertEqual(ids, {1})
        self.assertIsNot(display, self.lid)
        self.assertLess(axis.X * angle, -1)

    def multipart(self, degrees):
        # Build the shell as five separate solids; two barrels and four
        # flat leaves share a hardware layer. Names are not used for motion.
        bases = [
            (1, 1, self.box((0, 0, 0), (160, 100, 4))),
            (2, 1, self.box((0, 0, 4), (160, 3, 50))),
            (3, 1, self.box((0, 97, 4), (160, 100, 50))),
            (4, 1, self.box((0, 3, 4), (3, 97, 50))),
            (5, 1, self.box((157, 3, 4), (160, 97, 50))),
            (6, 3, self.box((15, 13, 5), (145, 85, 8))),
        ]
        lids = [(7, 2, self.lid.DuplicateBrep()), (8, 2, self.box((5, 5, 48), (155, 95, 50.5)))]
        hardware = []
        for i, x in enumerate([15, 115]):
            hardware.extend([
                (10+i, 4, self.pin(x, x+30)),
                (20+i, 4, self.box((x, 92, 49), (x+30, 102, 51))),
                (30+i, 4, self.box((x, 92, 51), (x+30, 102, 53))),
            ])
        for serial, _, geo in lids + hardware:
            if serial in (7, 8, 30, 31):
                geo.Rotate(math.radians(-degrees), rg.Vector3d.XAxis, self.origin)
        return lids, [], hardware, bases

    def test_stacked_lid_and_only_moving_leaves_follow_the_real_axis(self):
        for tilt in (35, 90, 105, 145):
            with self.subTest(tilt=tilt):
                parts = self.multipart(tilt)
                original = [geo for group in parts for _, _, geo in group]
                for geo in original:
                    geo.Rotate(0.78, rg.Vector3d.ZAxis, rg.Point3d.Origin)
                before = [g.DuplicateVertices() for g in original]
                ids, panel, axis, center, angle = assembly(*parts)
                self.assertEqual(ids, {7, 8, 30, 31})
                self.assertEqual(panel.Faces.Count, 24)
                self.assertAlmostEqual(math.degrees(abs(angle)), tilt)
                self.assertTrue(panel.Rotate(angle, axis, center))
                self.assertAlmostEqual(panel.GetBoundingBox(True).Min.Z, 48)
                self.assertAlmostEqual(panel.GetBoundingBox(True).Max.Z, 54.5)
                self.assertEqual([g.DuplicateVertices() for g in original], before)

    def test_rejects_uncertain_joint_and_unrelated_components(self):
        lids, pins, hardware, bases = self.multipart(105)
        for bad in [
            [h for h in hardware if h[0] >= 20],  # no verified cylinder
            hardware + [(50, 4, self.pin(60, 80, 104))],  # conflicting axis
            hardware + [(51, 4, self.box((72, 92, 49), (81, 102, 51)))],  # detached
        ]:
            self.assertIsNone(assembly(lids, pins, bad, bases))
        self.assertIsNone(assembly(*self.multipart(0)))  # both leaves parallel
        self.assertIsNone(assembly(lids + [(99, 2, lids[0][2])], pins, hardware, bases))
        self.assertIsNone(assembly(lids, pins, hardware, bases + [(99, 1, bases[0][2])]))
        self.assertIsNone(assembly(lids, pins, hardware, bases + [(99, 5, self.body)]))
        lids[1][2].Translate(rg.Vector3d(10, 0, 0))
        self.assertIsNone(assembly(lids, pins, hardware, bases))

    def test_rejects_ambiguous_axis_pose_or_body(self):
        self.assertIsNone(motion(self.lid, [self.pin(), self.pin(y=98)], [self.body]))
        self.assertIsNone(motion(self.lid, [self.pin(400, 510)], [self.body]))
        self.assertIsNone(motion(self.lid, [self.pin()], [self.body, self.body]))
        self.assertIsNone(motion(self.lid, [self.body], [self.body]))
        self.assertIsNone(motion(self.opened(-50), [self.pin()], [self.body]))


if __name__ == "__main__":
    unittest.main()
