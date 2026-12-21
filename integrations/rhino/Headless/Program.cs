using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using InspirationDrawer.Rhino;
using Rhino.Runtime.InProcess;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length != 2) return 2;
        Console.InputEncoding = System.Text.Encoding.UTF8;
        Console.OutputEncoding = System.Text.Encoding.UTF8;
        var output = Console.Out;
        try
        {
            var rpc = JsonNode.Parse(Console.ReadLine() ?? "")!.AsObject();
            RhinoInside.Resolver.Initialize(args[0]);
            var result = Call(rpc, args[1]);
            output.WriteLine("IDRAW_MCP " + JsonSerializer.Serialize(new { jsonrpc = "2.0", id = 1, result }));
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            output.WriteLine("IDRAW_MCP " + JsonSerializer.Serialize(new { jsonrpc = "2.0", id = 1, error = new { message = error.Message } }));
            return 1;
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)]
    private static object Call(JsonObject rpc, string directory)
    {
        if (rpc["method"]?.GetValue<string>() == "drawer/preparePluginPreview")
        {
            using var coreForArchive = new RhinoCore();
            return ArchivePluginCheckpoint.Prepare(directory);
        }
        var method = rpc["method"]?.GetValue<string>();
        if (method is "drawer/previewArchive" or "drawer/renderArchive" or "drawer/previewInventory" or "drawer/studioMesh")
        {
            // The desktop stages a validated snapshot in a private temporary folder.
            // This method never opens the modeling workspace or its active checkpoint.
            using var previewCore = new RhinoCore();
            if (method == "drawer/studioMesh")
                return BackgroundRhinoModel.StudioMesh(directory);
            if (method == "drawer/previewInventory")
                return BackgroundRhinoModel.PreviewInventory(Path.Combine(directory, "snapshot.3dm"));
            return Convert.ToBase64String(BackgroundRhinoModel.PreviewArchive(
                Path.Combine(directory, "snapshot.3dm"), method == "drawer/renderArchive"));
        }
        if (rpc["method"]?.GetValue<string>() != "tools/call") throw new ArgumentException("Unsupported MCP method.");
        var parameters = rpc["params"]!.AsObject();
        var tool = parameters["name"]?.GetValue<string>() ?? throw new ArgumentException("Missing background tool name.");
        using var core = new RhinoCore();
        return BackgroundRhinoModel.Execute(tool, parameters["arguments"]?.AsObject() ?? new JsonObject(), directory);
    }
}
