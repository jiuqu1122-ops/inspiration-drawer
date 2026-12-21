"""Offline checks for the native replay script, with no Rhino process or document.

Run with python -B scripts/tests/test_rhino_playback_motion.py
"""
import ast
import math
from pathlib import Path
import re
import unittest

try:
    import rhino3dm as rg
except ImportError:
    rg = None


def load_motion_helpers():
    path = Path(__file__).resolve().parents[2] / "src-tauri/harness-host/features/rhino-native-playback.py"
    tree = ast.parse(path.read_text(encoding="utf-8"))
    # Load just the geometry functions. Rhino display imports and the script
    # entry point require a full interactive Rhino process.
    tree.body = [node for node in tree.body if isinstance(node, ast.FunctionDef)
                 and node.name in ("_drawer_part_role", "_drawer_hinge_motion")]
    scope = dict(math=math, rg=rg, re=re)
    exec(compile(tree, str(path), "exec"), scope)
    return scope["_drawer_part_role"], scope["_drawer_hinge_motion"]


role, motion = load_motion_helpers()


class PartLabels(unittest.TestCase):
    def test_labels_and_layer_fallback(self):
        self.assertEqual(role("翻盖盒-盒身", ""), "body")
        self.assertEqual(role("翻盖盒-上盖", ""), "lid")
        self.assertEqual(role("上盖铰链", ""), "hinge")
        self.assertEqual(role("铰链销轴", ""), "pin")
        self.assertEqual(role("part-01", "BoxLid"), "lid")
        self.assertEqual(role("", "HingePin"), "pin")
        self.assertIsNone(role("open tab", "翻盖盒"))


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

    def test_rejects_ambiguous_axis_pose_or_body(self):
        self.assertIsNone(motion(self.lid, [self.pin(), self.pin(y=98)], [self.body]))
        self.assertIsNone(motion(self.lid, [self.pin(400, 510)], [self.body]))
        self.assertIsNone(motion(self.lid, [self.pin()], [self.body, self.body]))
        self.assertIsNone(motion(self.lid, [self.body], [self.body]))
        self.assertIsNone(motion(self.opened(-50), [self.pin()], [self.body]))


if __name__ == "__main__":
    unittest.main()
