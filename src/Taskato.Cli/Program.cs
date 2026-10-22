using System.IO.Pipes;
using System.Text;
using System.Text.Json;
using Taskato.Services.Automation;
using Taskato.Services.WebBridge;

namespace Taskato.Cli;

public static class Program
{
    public static async Task<int> Main(string[] args)
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        var id = Guid.NewGuid().ToString("N");
        var sent = false;
        try
        {
            if (args.Length == 0 || args.Contains("--help"))
            {
                Console.WriteLine(JsonSerializer.Serialize(new { ok = true, result = new
                {
                    usage = "Taskato.Cli --data-directory <运行中 Taskato 的 Data 目录> <command> [options]",
                    commands = new[] { "info", "projects list|add", "groups list|add", "tasks list|get|add|rename|move|complete|reopen|delete", "trash list|restore", "request --json <JSON>（或 --json - 从标准输入读取）" },
                    options = new[] { "--id 正整数", "--title 文本", "--parent-id ID|null", "--project-id ID", "--group-id ID（等同 parent-id）", "--keyword 文本", "--completed true|false", "--priority 0..3", "--offset 0", "--limit 1..200" },
                    notes = "项目=顶层、分组=第二层；tasks 可操作任意树节点。只按 ID 修改。删除包含子项并进入回收站。rename 保留详细说明。"
                } }, AutomationProtocol.Json));
                return 0;
            }
            var (directory, request) = await ParseAsync(args, id);
            using var pipe = new NamedPipeClientStream(".", AutomationProtocol.PipeName(directory), PipeDirection.InOut,
                PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            using var connectionTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            await pipe.ConnectAsync(connectionTimeout.Token);
            using var operationTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(35));
            var requestJson = JsonSerializer.Serialize(request, AutomationProtocol.Json);
            if (Encoding.UTF8.GetByteCount(requestJson) > AutomationProtocol.MaximumMessageBytes)
                throw new ArgumentException("请求超过 1 MiB。");
            sent = true;
            await AutomationProtocol.WriteAsync(pipe, requestJson, operationTimeout.Token);
            var responseJson = await AutomationProtocol.ReadAsync(pipe, operationTimeout.Token);
            var response = JsonSerializer.Deserialize<WebBridgeResponse>(responseJson, AutomationProtocol.Json);
            if (response is null || response.Id != request.Id) throw new IOException("响应 ID 不匹配。");
            Console.WriteLine(responseJson);
            return response.Ok ? 0 : response.Error?.Code == "internal_error" ? 5 : 3;
        }
        catch (Exception exception) when (exception is ArgumentException or JsonException or InvalidDataException)
        {
            return sent
                ? Fail(id, "outcome_unknown", "响应格式无效，操作可能已执行。请先查询实际状态，不要自动重试写操作。", 4)
                : Fail(id, "invalid_input", exception.Message, 2);
        }
        catch (Exception exception) when (exception is IOException or OperationCanceledException or TimeoutException or UnauthorizedAccessException)
        {
            return sent
                ? Fail(id, "outcome_unknown", "通信在发送后中断，操作可能已执行。请先查询实际状态，不要自动重试写操作。", 4)
                : Fail(id, "app_unavailable", "无法连接此数据目录的新版 Taskato；请确认程序已启动、目录准确、使用同一 Windows 用户。CLI 不会启动程序或直接写数据库。", 4);
        }
        catch (Exception)
        { return Fail(id, "internal_error", "CLI 发生内部错误。", 5); }
    }

    private static int Fail(string id, string code, string message, int exitCode)
    {
        Console.WriteLine(JsonSerializer.Serialize(WebBridgeResponse.Failure(id, code, message), AutomationProtocol.Json));
        return exitCode;
    }

    public static async Task<(string Directory, WebBridgeRequest Request)> ParseAsync(string[] args, string id)
    {
        var options = new Dictionary<string, string>(StringComparer.Ordinal);
        var words = new List<string>();
        for (var i = 0; i < args.Length; i++)
        {
            if (!args[i].StartsWith("--", StringComparison.Ordinal)) { words.Add(args[i]); continue; }
            var key = args[i];
            if (++i >= args.Length || !options.TryAdd(key, args[i])) throw new ArgumentException($"选项缺值或重复：{key}");
        }
        if (!options.Remove("--data-directory", out var directory) || string.IsNullOrWhiteSpace(directory))
            throw new ArgumentException("必须提供 --data-directory，明确选择正在运行的数据库目录。");
        directory = Path.GetFullPath(directory);
        if (words.SequenceEqual(new[] { "request" }))
        {
            if (!options.Remove("--json", out var json) || options.Count != 0) throw new ArgumentException("request 只接受 --json。");
            if (json == "-")
            {
                var buffer = new char[4096];
                var text = new StringBuilder();
                int count;
                while ((count = await Console.In.ReadAsync(buffer)) > 0)
                {
                    text.Append(buffer, 0, count);
                    if (text.Length > AutomationProtocol.MaximumMessageBytes) throw new ArgumentException("输入过长。");
                }
                json = text.ToString();
            }
            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object) throw new ArgumentException("请求必须是对象。");
            var names = new HashSet<string>();
            foreach (var property in root.EnumerateObject())
                if (property.Name is not ("method" or "params") || !names.Add(property.Name))
                    throw new ArgumentException("request 仅接受唯一的 method 和 params 字段。");
            if (!root.TryGetProperty("method", out var method) || method.ValueKind != JsonValueKind.String ||
                !root.TryGetProperty("params", out var parameters) || parameters.ValueKind != JsonValueKind.Object)
                throw new ArgumentException("需要字符串 method 和对象 params。");
            return (directory, new WebBridgeRequest { Id = id, Method = method.GetString()!, Params = parameters.Clone() });
        }
        var command = string.Join(" ", words);
        var endpoint = command switch
        {
            "info" => "info",
            "projects list" or "groups list" or "tasks list" => "list",
            "projects add" or "groups add" or "tasks add" => "create",
            "tasks get" => "get", "tasks rename" => "rename", "tasks move" => "move",
            "tasks complete" or "tasks reopen" => "complete", "tasks delete" => "delete",
            "trash list" => "trash", "trash restore" => "restore",
            _ => throw new ArgumentException("未知命令；使用 --help 查询支持的命令。")
        };
        var values = new Dictionary<string, object?>();
        if (endpoint is "list" or "create") values["entity"] = words[0] == "projects" ? "project" : words[0] == "groups" ? "group" : "task";
        if (endpoint == "complete") values["completed"] = command == "tasks complete";
        foreach (var (option, text) in options)
        {
            var key = option switch
            {
                "--id" => "taskId", "--title" => "title", "--parent-id" or "--group-id" => "parentId",
                "--project-id" => endpoint == "create" && words[0] == "groups" ? "parentId" : "projectId",
                "--keyword" => "keyword", "--completed" => "completed", "--priority" => "priority",
                "--offset" => "offset", "--limit" => "limit", _ => throw new ArgumentException($"未知选项：{option}")
            };
            object? value = key switch
            {
                "parentId" when text == "null" => null,
                "taskId" or "parentId" or "projectId" or "priority" or "offset" or "limit" =>
                    int.TryParse(text, out var number) ? number : throw new ArgumentException($"{option} 必须为整数。"),
                "completed" => text switch { "true" => true, "false" => false, _ => throw new ArgumentException("completed 必须为 true 或 false。") },
                _ => text
            };
            if (!values.TryAdd(key, value)) throw new ArgumentException($"参数重复：{option}");
        }
        return (directory, new WebBridgeRequest { Id = id, Method = "automation." + endpoint, Params = JsonSerializer.SerializeToElement(values) });
    }
}
