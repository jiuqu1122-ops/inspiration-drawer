using Rhino;
using Rhino.DocObjects;
using Rhino.FileIO;
using Rhino.Geometry;

internal static class ArchivePluginCheckpoint
{
    // The installed plugin's background preview opens working.3dm as a private
    // RhinoDoc and renders millimetre Breps/SubDs. Hand it only those geometries,
    // with their original IDs and preview colors, no linked assets or user data.
    internal static int Prepare(string directory)
    {
        if (RhinoApp.Version.Major != 9) throw new InvalidOperationException("需要 Rhino 9 内核。");
        using var source = File3dm.Read(Path.Combine(directory, "snapshot.3dm"))
            ?? throw new InvalidDataException("Rhino 9 无法读取归档。");
        if (source.Settings.ModelUnitSystem != UnitSystem.Millimeters)
            throw new InvalidDataException("此后台插件预览只支持毫米模型。");
        using var output = new File3dm();
        output.Settings.ModelUnitSystem = UnitSystem.Millimeters;
        output.Settings.ModelAbsoluteTolerance = source.Settings.ModelAbsoluteTolerance;
        foreach (var row in source.Objects)
        {
            var attrs = row.Attributes;
            if (attrs.Mode is ObjectMode.Hidden or ObjectMode.InstanceDefinitionObject ||
                source.AllLayers.FindIndex(attrs.LayerIndex) is { IsVisible: false }) continue;
            if (row.Geometry is not (Brep or SubD))
                throw new InvalidDataException($"Rhino 9 后台插件无法完整预览 {row.Geometry.ObjectType}。");
            using var visible = new ObjectAttributes {
                ObjectId = attrs.ObjectId, ColorSource = attrs.ColorSource, ObjectColor = attrs.ObjectColor,
            };
            if (output.Objects.Add(row.Geometry, visible) != attrs.ObjectId)
                throw new InvalidDataException("无法复制归档几何。");
        }
        if (output.Objects.Count == 0) throw new InvalidDataException("归档没有可见模型。");
        var bytes = output.ToByteArray(new File3dmWriteOptions { Version = 9, SaveUserData = false });
        if (bytes == null || bytes.Length == 0 || bytes.Length > 128 * 1024 * 1024)
            throw new InvalidDataException("无法生成后台预览快照。");
        using var target = new FileStream(Path.Combine(directory, "plugin-preview.3dm"), FileMode.CreateNew, FileAccess.Write, FileShare.None);
        target.Write(bytes);
        return output.Objects.Count;
    }
}
