using System.Runtime.InteropServices;
using Rhino;
using Rhino.DocObjects;
using Rhino.FileIO;
using Rhino.Geometry;

namespace InspirationDrawer.Rhino;

internal static partial class BackgroundRhinoModel
{
    internal static byte[] PreviewArchive(string snapshot, bool rendered = false)
    {
        // A script can save edited geometry while retaining an old embedded viewport.
        // Always render the archive geometry for a path-based chat preview.
        using var archive = File3dm.Read(snapshot) ?? throw new InvalidDataException("无法读取 3DM 模型。");
        var parts = new List<ReviewPart>();
        var visibility = new Dictionary<int, bool>();
        foreach (var obj in archive.Objects)
        {
            if (!obj.Attributes.Visible || obj.Attributes.Mode is ObjectMode.Hidden or ObjectMode.InstanceDefinitionObject) continue;
            var layer = archive.AllLayers.FindIndex(obj.Attributes.LayerIndex);
            if (layer != null && !LayerVisible(layer)) continue;
            var part = ReviewObject(obj.Attributes, obj.Geometry, archive.AllMaterials.FindIndex);
            if (rendered)
            {
                var attrs = obj.Attributes;
                var materialIndex = attrs.MaterialSource == ObjectMaterialSource.MaterialFromObject
                    ? attrs.MaterialIndex : layer?.RenderMaterialIndex ?? -1;
                var material = materialIndex >= 0 ? archive.AllMaterials.FindIndex(materialIndex) : null;
                var displayColor = attrs.ColorSource == ObjectColorSource.ColorFromObject
                    ? attrs.ObjectColor : layer?.Color ?? part.Color;
                part = part with { Color = material?.DiffuseColor ?? displayColor };
            }
            parts.Add(part);
        }
        // A dedicated rendered preview must be complete. Do not return a sheet of
        // edges when one of the solids could not be meshed.
        if (rendered) return ReviewSheet(parts.ToArray(), view: ReviewOutput.ArchiveRender);
        var unit = archive.Settings.ModelUnitSystem == UnitSystem.Millimeters ? "mm" : archive.Settings.ModelUnitSystem.ToString();
        try { return ReviewSheet(parts.ToArray(), unit, ReviewOutput.ArchiveSheet); }
        catch (Exception error) when (error is SEHException or InvalidOperationException)
        {
            // Some older/scripted Breps have neither render meshes nor a shape the
            // installed mesher accepts. Project the actual 3DM edges in all four views.
            return ArchiveWireframe(parts, unit);
        }

        bool LayerVisible(Layer layer)
        {
            if (visibility.TryGetValue(layer.Index, out var visible)) return visible;
            var current = layer;
            var seen = new HashSet<Guid>();
            while (current.IsVisible && current.ParentLayerId != Guid.Empty)
            {
                if (!seen.Add(current.Id)) throw new InvalidDataException("模型图层循环引用。");
                current = archive.AllLayers.FindId(current.ParentLayerId)
                    ?? throw new InvalidDataException("模型缺少父图层。");
            }
            return visibility[layer.Index] = current.IsVisible;
        }
    }

    private static byte[] ArchiveWireframe(List<ReviewPart> parts, string unit)
    {
        var lines = new List<ReviewTriangle>();
        for (var index = 0; index < parts.Count; index++)
        {
            var geometry = parts[index].Shape;
            switch (geometry)
            {
                case Curve curve: AddCurve(curve); break;
                case Brep brep:
                    foreach (var edge in brep.Edges) AddCurve(edge);
                    break;
                case Mesh mesh:
                    for (var i = 0; i < mesh.TopologyEdges.Count; i++)
                    {
                        var edge = mesh.TopologyEdges.EdgeLine(i);
                        Segment(edge.From, edge.To);
                    }
                    break;
                default:
                    using (var converted = Brep.TryConvertBrep(geometry))
                    {
                        if (converted == null) throw new InvalidDataException($"无法绘制模型中的 {geometry.ObjectType}。");
                        foreach (var edge in converted.Edges) AddCurve(edge);
                    }
                    break;
            }

            void AddCurve(Curve curve)
            {
                var domain = curve.Domain;
                var samples = curve.IsLinear() ? 1 : Math.Clamp((long)curve.SpanCount * 8, 32, 1024);
                var from = curve.PointAtStart;
                for (var i = 1; i <= samples; i++)
                {
                    var to = curve.PointAt(domain.ParameterAt((double)i / samples));
                    Segment(from, to);
                    from = to;
                }
            }

            void Segment(Point3d a, Point3d b)
            {
                if (!a.IsValid || !b.IsValid) throw new InvalidDataException("模型含有无效的边线坐标。");
                if (lines.Count >= 200_000) throw new InvalidDataException("模型边线过于复杂。");
                var start = new ReviewPoint(a.X, a.Y, a.Z);
                var end = new ReviewPoint(b.X, b.Y, b.Z);
                // The existing rasterizer draws edge-on triangles as depth-tested segments.
                lines.Add(new(start, end, end, Color.FromArgb(48, 71, 83).ToArgb(), index + 1));
            }
        }
        return RenderReviewSheet(lines, unit, "WIREFRAME");
    }
}
