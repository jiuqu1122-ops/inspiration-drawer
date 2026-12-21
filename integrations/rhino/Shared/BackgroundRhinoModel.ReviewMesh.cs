using Rhino.Geometry;

namespace InspirationDrawer.Rhino;

internal static partial class BackgroundRhinoModel
{
    private enum ReviewOutput { Verification, ArchiveSheet, ArchiveRender }
    private const int ArchiveTriangleLimit = 600_000;

    private static byte[] ReviewSheet(ReviewPart[] parts, string unit = "mm", ReviewOutput view = ReviewOutput.Verification)
    {
        // Verification still remeshes live geometry. Only the two file-based
        // previews can reuse render meshes from the validated archive snapshot.
        var archive = view != ReviewOutput.Verification;
        var rendered = view == ReviewOutput.ArchiveRender;
        var triangles = new List<ReviewTriangle>();
        using var parameters = MeshingParameters.Default;
        for (var partIndex = 0; partIndex < parts.Length; partIndex++)
        {
            var part = parts[partIndex];
            VisitPartMeshes(part, parameters, archive, mesh =>
            {
                var before = triangles.Count;
                var smooth = rendered && mesh.Normals.Count == mesh.Vertices.Count;
                foreach (var f in mesh.Faces)
                {
                    Add(mesh, smooth, f.A, f.B, f.C);
                    if (f.IsQuad) Add(mesh, smooth, f.A, f.C, f.D);
                }
                return triangles.Count - before;
            });

            void Add(Mesh mesh, bool smooth, int ia, int ib, int ic)
            {
                var a = mesh.Vertices.Point3dAt(ia);
                var b = mesh.Vertices.Point3dAt(ib);
                var c = mesh.Vertices.Point3dAt(ic);
                if (!a.IsValid || !b.IsValid || !c.IsValid) throw new InvalidOperationException($"Invalid preview vertex for {part.Id}.");
                var normal = Vector3d.CrossProduct(b - a, c - a);
                if (!normal.Unitize()) return;
                int Shade(int index)
                {
                    var n = smooth ? mesh.Normals[index] : default;
                    return n.IsValid && !n.IsZero ? StudioColor(part.Color, n.X, n.Y, n.Z)
                        : StudioColor(part.Color, normal.X, normal.Y, normal.Z);
                }
                var rgb = rendered ? Shade(ia)
                    : LitColor(part.Color, normal.X, normal.Y, normal.Z);
                triangles.Add(new(new(a.X, a.Y, a.Z), new(b.X, b.Y, b.Z), new(c.X, c.Y, c.Z), rgb, partIndex + 1,
                    smooth ? Shade(ib) : 0, smooth ? Shade(ic) : 0));
                if (triangles.Count > (archive ? ArchiveTriangleLimit : 200_000)) throw new InvalidOperationException("The mesh is too complex for the chat preview.");
            }
        }
        return rendered ? RenderModel(triangles) : RenderReviewSheet(triangles, unit);
    }

    private static void VisitPartMeshes(ReviewPart part, MeshingParameters parameters, bool archive, Func<Mesh, int> append)
    {
        var meshes = part.Shape switch
        {
            Brep brep => archive ? RenderMeshes(brep, parameters) : Mesh.CreateFromBrep(brep, parameters),
            SubD subd when Mesh.CreateFromSubD(subd, 2) is { } mesh => [mesh],
            Mesh savedMesh => [archive ? savedMesh : savedMesh.DuplicateMesh()],
            Extrusion extrusion => MeshExtrusion(extrusion, parameters, archive),
            Surface surface when archive => MeshSurface(surface, parameters),
            _ => null,
        };
        var total = 0;
        try
        {
            foreach (var mesh in meshes ?? [])
            {
                if (mesh == null || mesh.Faces.Count == 0 || (archive && !mesh.IsValid)) throw new InvalidOperationException($"Incomplete preview mesh for {part.Id}.");
                var count = append(mesh);
                if (archive && count == 0) throw new InvalidOperationException($"No drawable triangles in a face of {part.Id}.");
                total += count;
            }
        }
        finally
        {
            if (meshes != null) foreach (var mesh in meshes)
                if (!ReferenceEquals(mesh, part.Shape)) mesh?.Dispose();
        }
        if (total == 0) throw new InvalidOperationException($"No drawable preview geometry for {part.Id}.");
    }

    private static Mesh[]? MeshExtrusion(Extrusion extrusion, MeshingParameters parameters, bool archive)
    {
        using var brep = extrusion.ToBrep(true);
        return brep == null ? null : archive ? RebuildMeshes(brep, parameters) : Mesh.CreateFromBrep(brep, parameters);
    }

    private static Mesh[]? MeshSurface(Surface surface, MeshingParameters parameters)
    {
        using var brep = surface.ToBrep();
        return brep == null ? null : RebuildMeshes(brep, parameters);
    }

    private static Mesh[]? RebuildMeshes(Brep brep, MeshingParameters parameters)
    {
        var rebuilt = Mesh.CreateFromBrep(brep, parameters);
        if (rebuilt?.Length == brep.Faces.Count) return rebuilt;
        if (rebuilt != null) foreach (var item in rebuilt) item?.Dispose();
        return null;
    }

    private static Mesh[]? RenderMeshes(Brep brep, MeshingParameters parameters)
    {
        // Saved render meshes are per face. Mixing an incomplete subset with other
        // parts can leave a plausible-looking render of just the decorations.
        var count = brep.Faces.Count;
        if (count == 0 || count > ArchiveTriangleLimit) return null;
        var cached = new Mesh[count];
        for (var i = 0; i < count; i++)
        {
            var mesh = brep.Faces[i].GetMesh(MeshType.Render);
            if (mesh == null || mesh.Faces.Count == 0 || !mesh.IsValid)
            {
                mesh?.Dispose();
                foreach (var previous in cached) previous?.Dispose();
                return RebuildMeshes(brep, parameters);
            }
            cached[i] = mesh;
        }
        return cached;
    }
}
