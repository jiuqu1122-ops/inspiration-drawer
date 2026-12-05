using System.Text.Json.Nodes;
using Rhino.DocObjects;
using Rhino.Geometry;

namespace InspirationDrawer.Rhino;

internal static partial class BackgroundRhinoModel
{
    private static Brep[] Difference(RhinoObject[] targets, JsonObject input)
    {
        var body = (Brep)targets[0].Geometry;
        var cutters = targets.Skip(1).Select(obj => (Brep)obj.Geometry).ToArray();
        using var extended = input.ContainsKey("cutterExtension") ? ExtendCutter(cutters, input["cutterExtension"]) : null;
        if (extended != null) cutters[0] = extended;
        var results = Brep.CreateBooleanDifference(new[] { body }, cutters, Tolerance);
        if (results is { Length: > 0 }) return results;

        var box = body.GetBoundingBox(true);
        var inside = cutters.Select(cutter => cutter.GetBoundingBox(true))
            .All(c => box.Contains(c.Min, true) && box.Contains(c.Max, true));
        throw new InvalidOperationException(inside
            ? "差集未返回实体。刀具包围盒完全位于主体包围盒内。若要开口，按清单坐标让刀具越过开口端面，保留底厚，再验证去料点。"
            : "差集未返回实体。请检查主体和刀具是否相交、是否仅相切，或主体是否被全部切除。");
    }

    // Stretch a private cutter along a world axis. Its opposite end stays fixed.
    // The working operands are consumed only after the normal difference validations succeed.
    private static Brep ExtendCutter(Brep[] cutters, JsonNode? node)
    {
        if (cutters.Length != 1 || node is not JsonObject extension)
            throw new ArgumentException("cutterExtension requires a single cutter and {direction, distance}.");
        var direction = extension["direction"]?.GetValue<string>();
        if (direction is not ("+X" or "-X" or "+Y" or "-Y" or "+Z" or "-Z"))
            throw new ArgumentException("cutterExtension.direction must be a signed world axis.");
        var distance = Number(extension["distance"], 0.05);
        var box = cutters[0].GetBoundingBox(true);
        var axis = "XYZ".IndexOf(direction[1]);
        var span = box.Max[axis] - box.Min[axis];
        if (!box.IsValid || span <= Tolerance) throw new ArgumentException("Cutter has no usable span along this axis.");
        var factors = new[] { 1.0, 1.0, 1.0 };
        factors[axis] += distance / span;
        var plane = Plane.WorldXY;
        plane.Origin = direction[0] == '+' ? box.Min : box.Max;
        var copy = cutters[0].DuplicateBrep();
        try
        {
            if (!copy.Transform(Transform.Scale(plane, factors[0], factors[1], factors[2])) || !copy.IsSolid || !copy.IsValid)
                throw new InvalidOperationException("Axial extension did not produce a valid solid cutter.");
            return copy;
        }
        catch { copy.Dispose(); throw; }
    }
}
