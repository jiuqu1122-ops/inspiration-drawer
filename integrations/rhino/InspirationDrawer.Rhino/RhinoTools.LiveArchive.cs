using System.Text.Json.Nodes;
using Rhino;
using Rhino.DocObjects;
using Rhino.FileIO;

namespace InspirationDrawer.Rhino;

internal static partial class RhinoTools
{
    internal static Task<JsonNode> ExportLiveArchive(JsonObject args)
    {
        var serial = args["documentId"]?.GetValue<uint>() ?? 0;
        var slot = args["slot"]?.GetValue<string>() ?? "";
        const string prefix = "drawer-live-";
        if (serial == 0 || !slot.StartsWith(prefix, StringComparison.Ordinal)
            || slot.Length != prefix.Length + 16 || !slot[prefix.Length..].All(char.IsAsciiLetterOrDigit))
            throw new ArgumentException("缺少有效的文档序号或导出暂存位置。");
        return OnUi(serial, doc =>
        {
            var directory = Path.Combine(Path.GetTempPath(), slot);
            if (!Directory.Exists(directory) || File.GetAttributes(directory).HasFlag(FileAttributes.ReparsePoint))
                throw new IOException("Rhino 导出暂存目录不可用。");
            var expected = doc.Objects.GetObjectList(ObjectType.AnyObject)
                .Where(obj => !obj.IsDeleted).Select(obj => obj.Id).ToHashSet();
            if (expected.Count == 0) throw new InvalidOperationException("绑定的 Rhino 文档没有可交付的对象。");
            var id = Guid.NewGuid().ToString("N");
            var path = Path.Combine(directory, id + ".3dm");
            using var options = new FileWriteOptions { UpdateDocumentPath = false, SuppressDialogBoxes = true };
            if (!doc.Write3dmFile(path, options)) throw new IOException("Rhino 未能写入文档副本。");
            using var archive = File3dm.Read(path) ?? throw new IOException("无法重新读取 Rhino 文档副本。");
            // File3dmObjectTable has sparse component indices. Its IList indexer is not an ordinal iterator.
            var stored = new HashSet<Guid>();
            foreach (var obj in archive.Objects)
            {
                if (obj?.Attributes is not { } attributes || obj.Geometry?.IsValid != true || !stored.Add(attributes.ObjectId))
                    throw new IOException("3DM 重读发现无效或重复的对象。");
            }
            if (archive.Settings.ModelUnitSystem != doc.ModelUnitSystem || stored.Count != archive.Objects.Count || !expected.IsSubsetOf(stored))
                throw new IOException("3DM 重读的单位或对象校验失败。");
            var file = new JsonObject { ["id"] = id, ["format"] = "3dm", ["name"] = "Rhino 模型.3dm",
                ["path"] = path, ["size"] = new FileInfo(path).Length, ["mimeType"] = "model/vnd.3dm" };
            return new JsonObject { ["source"] = "rhino", ["documentId"] = serial,
                ["readback"] = new JsonObject { ["verified"] = true, ["objectCount"] = stored.Count,
                    ["units"] = archive.Settings.ModelUnitSystem.ToString() }, ["files"] = new JsonArray(file) };
        }, waitForDispatchedWrite: true);
    }
}
