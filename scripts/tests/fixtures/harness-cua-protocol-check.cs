// Runs against the published net48 DLLs; no helper, native channel or desktop API is opened.
using System;
using System.Text.Json;
using DeepSeek.Cua.Protocol;

internal static class DrawerCuaProtocolCheck
{
    private static int checks;
    private static void Check(bool condition, string message)
    {
        if (!condition) throw new Exception(message);
        checks++;
    }
    private static void Refuse(string json)
    {
        try { NativeRequest.Parse(WireJson.Parse(json)); }
        catch (NativeFailure failure)
        {
            Check(failure.Code == "INVALID_ARGUMENT", "Unexpected protocol refusal: " + failure.Code);
            return;
        }
        throw new Exception("Unsafe native request was accepted");
    }
    public static void Main()
    {
        var jsonVersion = typeof(JsonDocument).Assembly.GetName().Version;
        Check(jsonVersion >= new Version(11, 0, 0, 1), "Published JSON assembly must contain the 11.0.1 security fix");
        var capability = NativeRequest.Parse(WireJson.Parse("{\"id\":\"caps\",\"method\":\"getCapabilities\",\"params\":{}}"));
        Check(capability.Id == "caps", "Native requests preserve correlation");
        var focus = NativeRequest.Parse(WireJson.Parse("{\"id\":\"focus\",\"method\":\"activateWindow\",\"params\":{\"appHandle\":\"app\",\"windowId\":\"9007199254740993\"}}"));
        Check(focus.Params.GetProperty("windowId").GetString() == "9007199254740993", "Focus must preserve the exact window ID");
        foreach (var value in new[] { "null", "123", "\"0\"", "\"001\"", "\"-1\"", "\"1.5\"", "\" 1\"", "\"1 \"", "\"10000000000000000000\"", "\"\"" })
            Refuse("{\"id\":\"focus\",\"method\":\"activateWindow\",\"params\":{\"appHandle\":\"app\",\"windowId\":" + value + "}}");
        Refuse("{\"id\":\"focus\",\"method\":\"activateWindow\",\"params\":{\"appHandle\":\"app\"}}");
        Refuse("{\"id\":\"focus\",\"method\":\"activateWindow\",\"params\":{\"appHandle\":\"\",\"windowId\":\"1\"}}");
        Refuse("{\"id\":\"focus\",\"method\":\"activateWindow\",\"params\":{\"appHandle\":\"app\",\"windowId\":\"1\",\"script\":\"forbidden\"}}");
        Console.WriteLine(checks + " published net48 CUA protocol checks passed (System.Text.Json " + jsonVersion + ")");
    }
}
