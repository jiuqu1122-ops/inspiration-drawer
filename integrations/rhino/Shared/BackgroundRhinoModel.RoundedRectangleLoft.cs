using System.Text.Json.Nodes;
using Rhino.Geometry;

namespace InspirationDrawer.Rhino;

internal static partial class BackgroundRhinoModel
{
    private static PolyCurve RoundedRectangleProfile(Point3d center, double width, double depth, double radius)
    {
        if (Math.Min(width, depth) - 2 * radius <= Tolerance)
            throw new ArgumentException("Rounded rectangle radius must leave four straight sides longer than 0.01 mm.");
        var x = width / 2;
        var y = depth / 2;
        Point3d At(double u, double v) => new(center.X + u, center.Y + v, center.Z);
        Point3d[] tangencies = [
            At(-x + radius, -y), At(x - radius, -y), At(x, -y + radius), At(x, y - radius),
            At(x - radius, y), At(-x + radius, y), At(-x, y - radius), At(-x, -y + radius)
        ];
        var profile = new PolyCurve();
        try
        {
            for (int i = 0; i < tangencies.Length; i += 2)
            {
                var side = new Line(tangencies[i], tangencies[i + 1]);
                var corner = new Arc(side.To, side.UnitTangent, tangencies[(i + 2) % 8]);
                if (!corner.IsValid || Math.Abs(corner.Radius - radius) > Tolerance ||
                    !profile.Append(side) || !profile.Append(corner))
                    throw new ArgumentException("Could not construct the tangent lines and circular arcs of the rounded rectangle.");
            }
            var bounds = profile.GetBoundingBox(true);
            if (!profile.IsClosed || !profile.IsValid || profile.SegmentCount != 8 ||
                !bounds.Min.EpsilonEquals(At(-x, -y), Tolerance) || !bounds.Max.EpsilonEquals(At(x, y), Tolerance))
                throw new ArgumentException("Rounded rectangle section failed closure or dimension verification.");
            return profile;
        }
        catch { profile.Dispose(); throw; }
    }

    private static Brep RoundedRectangleLoft(JsonNode? input)
    {
        if (input is not JsonArray layers || layers.Count is < 2 or > 12)
            throw new ArgumentException("roundedRectangleSections needs 2–12 XY sections with ordered Z heights.");
        var rings = new List<PolyCurve>();
        var strips = new List<Brep>();
        try
        {
            double previousZ = 0;
            int direction = 0;
            foreach (var entry in layers)
            {
                if (entry is not JsonObject layer || layer.Any(p => p.Key is not ("center" or "width" or "depth" or "radius")))
                    throw new ArgumentException("Each rounded rectangle section takes center [x,y,z], width, depth and radius in mm.");
                var center = Point(layer["center"]);
                if (rings.Count > 0)
                {
                    var dz = center.Z - previousZ;
                    if (Math.Abs(dz) <= Tolerance || (direction != 0 && Math.Sign(dz) != direction))
                        throw new ArgumentException("Rounded rectangle Z heights must be strictly ordered, more than 0.01 mm apart.");
                    direction = Math.Sign(dz);
                }
                rings.Add(RoundedRectangleProfile(center, Length(layer["width"]), Length(layer["depth"]), Length(layer["radius"])));
                previousZ = center.Z;
            }
            // Loft matching lines/arcs independently. Whole-curve arc-length parametrization can
            // shift tangent points between rings of different aspect ratios. Ruled spans cannot overshoot.
            for (int segment = 0; segment < 8; segment++)
            {
                var sectionCurves = rings.Select(ring => ring.SegmentCurve(segment)).ToArray();
                try
                {
                    var faces = Brep.CreateFromLoft(sectionCurves, Point3d.Unset, Point3d.Unset, LoftType.Straight, false);
                    if (faces == null || faces.Length == 0) throw new ArgumentException("Could not loft corresponding rounded rectangle segments.");
                    strips.AddRange(faces);
                }
                finally { foreach (var curve in sectionCurves) curve.Dispose(); }
            }
            var shells = Brep.JoinBreps(strips, Tolerance) ?? [];
            try
            {
                if (shells.Length != 1) throw new ArgumentException("Rounded rectangle loft did not join into one shell.");
                return shells[0].CapPlanarHoles(Tolerance) ?? throw new ArgumentException("Could not close the rounded rectangle loft.");
            }
            finally { foreach (var shell in shells) shell.Dispose(); }
        }
        finally
        {
            foreach (var strip in strips) strip.Dispose();
            foreach (var ring in rings) ring.Dispose();
        }
    }
}
