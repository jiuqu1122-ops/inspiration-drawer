namespace InspirationDrawer.Rhino;

internal static partial class BackgroundRhinoModel
{
    // Wire names of the per-object evidence returned to callers. No Rhino/native handles escape.
    internal sealed record ReviewObjectFacts(Guid id, string? name, string geometryType, bool valid, bool isMesh,
        bool solid, int boundaryEdgeCount, double[] min, double[] max, Guid? materialId = null, string? materialDiffuse = null, double? transparency = null);

    internal static object VerifyReadback<T>(T[] current, T[] saved, Func<T, ReviewObjectFacts> inspect, Func<T, T, string?> nativeMismatch, double tolerance)
    {
        if (saved.Length == 0 || saved.Length != current.Length)
            throw new InvalidDataException($"3DM readback: expected {current.Length} objects, found {saved.Length}.");
        var expected = current.Select(part => (part, facts: inspect(part))).ToDictionary(p => p.facts.id);
        var objects = saved.Select(part =>
        {
            var disk = inspect(part);
            InvalidDataException Changed(string detail) => new($"3DM readback: {disk.id} ({disk.geometryType}): {detail}.");
            if (disk.id == Guid.Empty || !expected.Remove(disk.id, out var live)) throw Changed("unexpected, empty or repeated object ID");
            var before = live.facts;
            if (!disk.valid || !before.valid) throw Changed($"valid live={before.valid}, file={disk.valid}");
            if (disk.geometryType != before.geometryType) throw Changed($"type {before.geometryType} -> {disk.geometryType}");
            if (disk.name != before.name) throw Changed($"name '{before.name}' -> '{disk.name}'");
            if (disk.isMesh != before.isMesh) throw Changed($"isMesh {before.isMesh} -> {disk.isMesh}");
            if (disk.solid != before.solid) throw Changed($"solid {before.solid} -> {disk.solid}");
            if (disk.boundaryEdgeCount != before.boundaryEdgeCount) throw Changed($"boundaryEdgeCount {before.boundaryEdgeCount} -> {disk.boundaryEdgeCount}");
            if (disk.materialId != before.materialId || disk.materialDiffuse != before.materialDiffuse || disk.transparency != before.transparency)
                throw Changed("object material binding, diffuse color or transparency mismatch");
            void CheckCorner(string label, double[] a, double[] b)
            {
                if (a.Length != 3 || b.Length != 3) throw Changed($"invalid bounds.{label} dimensions");
                for (int i = 0; i < 3; i++)
                    if (!(Math.Abs(a[i] - b[i]) <= tolerance)) throw Changed($"bounds.{label}.{"XYZ"[i]} {a[i]:R} -> {b[i]:R}, tolerance {tolerance:R}");
            }
            CheckCorner("min", before.min, disk.min); CheckCorner("max", before.max, disk.max);
            if (nativeMismatch(live.part, part) is { } reason) throw Changed(reason);
            return disk;
        }).ToArray();
        var meshCount = objects.Count(p => p.isMesh);
        return new { verified = true, units = "Millimeters", objectCount = objects.Length, solidCount = objects.Count(p => p.solid),
            meshCount, hasMesh = meshCount != 0, min = Enumerable.Range(0, 3).Select(i => objects.Min(p => p.min[i])).ToArray(),
            max = Enumerable.Range(0, 3).Select(i => objects.Max(p => p.max[i])).ToArray(), objects };
    }

    // Some native Rhino readers still expect a MAX_PATH-sized buffer. Managed file I/O and
    // the final same-volume rename can handle longer workspace and result paths.
    private const int NativeReviewPathLimit = 240;

    private static string ShortReviewFile(string name)
    {
        foreach (var root in new[] { Path.GetTempPath(), Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "InspirationDrawer", "Temp") })
        {
            var path = Path.GetFullPath(Path.Combine(root, name));
            if (path.Length >= NativeReviewPathLimit) continue;
            Directory.CreateDirectory(root);
            return path;
        }
        throw new IOException("Rhino readback needs a shorter local temporary directory.");
    }

    private static void VerifySameBytes(Stream source, Stream copy)
    {
        source.Position = copy.Position = 0;
        if (source.Length != copy.Length || !System.Security.Cryptography.SHA256.HashData(source)
            .SequenceEqual(System.Security.Cryptography.SHA256.HashData(copy)))
            throw new InvalidDataException("The staged 3DM differs from the saved checkpoint.");
    }

    internal static object PublishReviewedFiles(string directory, string checkpoint,
        Func<string, (int Count, object Proof, byte[]? Png)> review)
    {
        var stem = Guid.NewGuid().ToString("N");
        var file = Path.Combine(directory, stem + ".3dm");
        var preview = Path.Combine(directory, stem + ".png");
        var temporaryName = "dr-" + stem[..16] + ".3dm";
        var pending = Path.GetFullPath(Path.Combine(directory, temporaryName));
        string? scratch = null;
        bool ownPending = false, ownPreview = false;
        try
        {
            using (var source = File.OpenRead(checkpoint))
            using (var output = new FileStream(pending, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                ownPending = true;
                source.CopyTo(output);
                output.Flush(true);
                VerifySameBytes(source, output);
            }
            (int Count, object Proof, byte[]? Png) result;
            long size;
            using (var staged = File.OpenRead(pending))
            {
                size = staged.Length;
                if (pending.Length < NativeReviewPathLimit) result = review(pending);
                else
                {
                    var shortPath = ShortReviewFile(temporaryName);
                    using (var output = new FileStream(shortPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    {
                        scratch = shortPath;
                        staged.CopyTo(output);
                    }
                    using var snapshot = File.OpenRead(shortPath);
                    VerifySameBytes(staged, snapshot);
                    result = review(shortPath);
                }
            }
            if (result.Png is { } png)
            {
                // Claim a new sidecar only. An unavailable preview must not discard a verified model.
                try
                {
                    using var output = new FileStream(preview, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                    ownPreview = true;
                    output.Write(png);
                    output.Flush(true);
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    if (ownPreview) File.Delete(preview);
                    ownPreview = false;
                }
            }
            File.Move(pending, file);
            ownPending = false;
            if (!ownPreview)
                return new { files = new[] { new { id = stem, name = "Rhino 模型.3dm", path = file, format = "3dm", size } },
                    objectCount = result.Count, readback = result.Proof, previewUnavailable = true };
            return new { files = new[] { new { id = stem, name = "Rhino 模型.3dm", path = file, format = "3dm", previewPath = preview, size } },
                objectCount = result.Count, readback = result.Proof };
        }
        catch
        {
            if (ownPreview) File.Delete(preview);
            throw;
        }
        finally
        {
            if (scratch != null) File.Delete(scratch);
            if (ownPending) File.Delete(pending);
        }
    }
}
