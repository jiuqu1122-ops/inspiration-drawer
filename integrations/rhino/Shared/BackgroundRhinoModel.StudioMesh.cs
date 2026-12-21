using System.Text.Json;
using Rhino.DocObjects;
using Rhino.FileIO;
using Rhino.Geometry;

namespace InspirationDrawer.Rhino;

internal static partial class BackgroundRhinoModel
{
    private const int StudioByteLimit = 128 * 1024 * 1024;

    // Only numeric mesh data and the archive object IDs leave the reader. In
    // particular, do not forward plug-in data, texture paths, or object names.
    internal static object StudioMesh(string directory)
    {
        using var archive = File3dm.Read(Path.Combine(directory, "snapshot.3dm"))
            ?? throw new InvalidDataException("无法读取 3DM 模型。");
        using var parameters = MeshingParameters.Default;
        var ids = new HashSet<Guid>();
        var triangleCount = 0;
        var destination = Path.Combine(directory, "studio.json");
        // The host pins the enclosing directory against rename. Publish in
        // place under an exclusive handle; the host waits for the RPC receipt.
        var created = false;
        try
        {
            long bytes;
            using (var file = new FileStream(destination, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                created = true;
                using var writer = new Utf8JsonWriter(file);
                writer.WriteStartObject();
                writer.WriteNumber("version", 1);
                writer.WriteStartArray("parts");
                VisitArchiveParts(archive, true, (part, material) =>
                {
                    if (part.Id == Guid.Empty || !ids.Add(part.Id)) throw new InvalidDataException("3DM 零件标识无效。");
                    if (ids.Count > 2048) throw new InvalidDataException("渲染零件数量超出限制。");
                    triangleCount += WriteStudioPart(writer, part, material, parameters, ArchiveTriangleLimit - triangleCount);
                });
                if (ids.Count == 0) throw new InvalidDataException("模型没有可见零件。");
                writer.WriteEndArray();
                writer.WriteEndObject();
                CheckStudioSize(writer);
                writer.Flush();
                bytes = file.Length;
            }
            return new { version = 1, partCount = ids.Count, triangleCount, bytes };
        }
        catch
        {
            if (created) File.Delete(destination);
            throw;
        }
    }

    private static void CheckStudioSize(Utf8JsonWriter writer)
    {
        if (writer.BytesCommitted + writer.BytesPending > StudioByteLimit)
            throw new InvalidDataException("渲染网格超出大小限制。");
        if (writer.BytesPending >= 65536) writer.Flush();
    }

    private static (Color color, double roughness, double metallic) StudioMaterial(Color color, Material? material)
    {
        // Only PBR materials provide measured roughness and metallic values.
        // Legacy and object/layer colors use a neutral satin finish.
        if (material?.IsPhysicallyBased != true) return (color, .5, 0);
        var pbr = material.PhysicallyBased;
        var c = pbr.BaseColor;
        static int Channel(float value) => checked((int)Math.Round(255 * Math.Clamp(value, 0, 1)));
        return (Color.FromArgb(Channel(c.R), Channel(c.G), Channel(c.B)),
            Math.Clamp(pbr.Roughness, 0, 1), Math.Clamp(pbr.Metallic, 0, 1));
    }

    private static int WriteStudioPart(Utf8JsonWriter writer, ReviewPart part, Material? material, MeshingParameters parameters, int remaining)
    {
        var vertices = new List<(Point3d point, Vector3d normal)>();
        var triangles = new List<(int a, int b, int c)>();
        VisitPartMeshes(part, parameters, true, mesh =>
        {
            // Preserve seams and sharp edges. Indices are local to a mesh
            // fragment; distinct Brep faces can share positions, not normals.
            var indices = new Dictionary<int, int>();
            var before = triangles.Count;
            var smooth = mesh.Normals.Count == mesh.Vertices.Count;
            int Index(int index, Point3d point, Vector3d face)
            {
                if (indices.TryGetValue(index, out var found)) return found;
                if (Math.Abs(point.X) > 1e12 || Math.Abs(point.Y) > 1e12 || Math.Abs(point.Z) > 1e12)
                    throw new InvalidDataException("渲染顶点坐标超出范围。");
                Vector3d normal = smooth ? mesh.Normals[index] : default;
                var next = vertices.Count;
                if (normal.IsValid && normal.Unitize()) indices.Add(index, next);
                else normal = face; // No normal on file: keep this triangle flat.
                vertices.Add((point, normal));
                return next;
            }
            void Add(int ia, int ib, int ic)
            {
                var a = mesh.Vertices.Point3dAt(ia);
                var b = mesh.Vertices.Point3dAt(ib);
                var c = mesh.Vertices.Point3dAt(ic);
                if (!a.IsValid || !b.IsValid || !c.IsValid) throw new InvalidDataException("无效渲染顶点。");
                var n = Vector3d.CrossProduct(b - a, c - a);
                if (!n.Unitize()) return;
                if (triangles.Count >= remaining) throw new InvalidDataException("渲染三角面数量超出限制。");
                triangles.Add((Index(ia, a, n), Index(ib, b, n), Index(ic, c, n)));
            }
            foreach (var f in mesh.Faces)
            {
                Add(f.A, f.B, f.C);
                if (f.IsQuad) Add(f.A, f.C, f.D);
            }
            return triangles.Count - before;
        });

        void Triple(double x, double y, double z)
        {
            writer.WriteStartArray();
            writer.WriteNumberValue(x);
            writer.WriteNumberValue(y);
            writer.WriteNumberValue(z);
            writer.WriteEndArray();
            CheckStudioSize(writer);
        }
        var (color, roughness, metallic) = StudioMaterial(part.Color, material);
        writer.WriteStartObject();
        writer.WriteString("id", part.Id);
        writer.WritePropertyName("color");
        Triple(color.R, color.G, color.B);
        writer.WriteNumber("roughness", roughness);
        writer.WriteNumber("metallic", metallic);
        writer.WriteStartArray("vertices");
        foreach (var (v, _) in vertices) Triple(v.X, v.Y, v.Z);
        writer.WriteEndArray();
        writer.WriteStartArray("normals");
        foreach (var (_, n) in vertices) Triple(n.X, n.Y, n.Z);
        writer.WriteEndArray();
        writer.WriteStartArray("triangles");
        foreach (var (a, b, c) in triangles) Triple(a, b, c);
        writer.WriteEndArray();
        writer.WriteEndObject();
        return triangles.Count;
    }
}
