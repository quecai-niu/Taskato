using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Taskato.Models;
using Taskato.Services;
using Taskato.Services.Automation;
using Taskato.Services.WebBridge;
using Taskato.ViewModels;

internal static partial class Program
{
    private static async Task RunAutomationTestsAsync(string? cliPath, bool runIpc)
    {
        var directory = Path.Combine(Path.GetTempPath(), "TaskatoAutomationTests", Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(directory);
        var database = new DatabaseService(Path.Combine(directory, "taskato.db"));
        await database.InitializeAsync();
        var settings = new SettingsService(Path.Combine(directory, "settings.json"));
        var viewModel = new MainViewModel(database, new PomodoroService(25, 5), settings, new FeishuService(settings));
        using var bridge = new WebBridgeService(database, viewModel, settings);
        var changes = 0;
        database.OnDataChanged += () => Interlocked.Increment(ref changes);
        var checks = 0;
        void Check(bool condition, string message) { Assert(condition, message); checks++; }
        async Task<WebBridgeResponse> Call(string action, object parameters) => await bridge.ProcessRequestAsync(new WebBridgeRequest
        { Id = Guid.NewGuid().ToString("N"), Method = "automation." + action, Params = JsonSerializer.SerializeToElement(parameters) });
        JsonElement Result(WebBridgeResponse response)
        {
            Check(response.Ok, $"自动化请求应成功：{response.Error}");
            return JsonSerializer.SerializeToElement(response.Result, AutomationProtocol.Json);
        }
        async Task<int> Create(string title, int? parentId = null, string entity = "task") =>
            Result(await Call("create", new { title, parentId, entity })).GetProperty("id").GetInt32();
        async Task Error(string action, object parameters, string code)
        { var response = await Call(action, parameters); Check(!response.Ok && response.Error?.Code == code, $"{action} 应返回 {code}，实际为 {response.Error}"); }
        try
        {
            var project = await Create("项目 中文 🍅", entity: "project");
            var group = await Create("分组", project, "group");
            var leaf = await Create("任务 原名\n详细说明 \"引号\" 和 \\ 路径 🍅", group);
            var sameName = await Create("任务 原名", group);
            var list = Result(await Call("list", new { entity = "group", projectId = project }));
            Check(list.GetProperty("total").GetInt32() == 1, "应按项目查询分组。");
            var task = Result(await Call("get", new { taskId = leaf }));
            Check(task.GetProperty("pathIds").EnumerateArray().Select(item => item.GetInt32()).SequenceEqual(new[] { project, group, leaf }), "路径应包含稳定 ID。");
            Check(Result(await Call("list", new { keyword = "任务 原名", parentId = group, limit = 1 })).GetProperty("total").GetInt32() == 2, "重名查询应保留全部匹配项并支持分页。");
            Result(await Call("rename", new { taskId = leaf, title = "新的名称 🍅" }));
            Check((await database.GetTaskByIdAsync(leaf))!.Title == "新的名称 🍅\n详细说明 \"引号\" 和 \\ 路径 🍅", "重命名必须保留详细说明与 Unicode。");
            Check((await database.GetTaskByIdAsync(sameName))!.Title == "任务 原名", "同名另一任务不可误改。");
            await Error("get", new { taskId = 0 }, "invalid_params");
            await Error("get", new { taskId = -1 }, "invalid_params");
            await Error("get", new { taskId = "1" }, "invalid_params");
            await Error("get", new { taskId = int.MaxValue }, "task_not_found");
            await Error("create", new { entity = "group", title = "错误分组", parentId = leaf }, "invalid_parent");
            await Error("create", new { title = "  " }, "invalid_title");
            await Error("create", new { title = "test", priority = 8 }, "invalid_params");
            await Error("move", new { taskId = leaf }, "invalid_params");
            await Error("move", new { taskId = leaf, parentId = "unknown" }, "invalid_params");
            await Error("move", new { taskId = leaf, parentId = int.MaxValue }, "invalid_move");
            await Error("move", new { taskId = project, parentId = leaf }, "invalid_move");
            await Error("move", new { taskId = leaf, parentId = leaf }, "invalid_move");
            await Error("rename", new { taskId = leaf, title = "bad\nname" }, "invalid_title");
            await Error("list", new { limit = 0 }, "invalid_params");
            await Error("list", new { completed = "yes" }, "invalid_params");
            await Error("list", new { extra = true }, "invalid_params");
            await Error("complete", new { taskId = group, completed = true }, "parent_has_open_leaves");
            var depth3 = await Create("第三层", leaf);
            var depth4 = await Create("第四层", depth3);
            await Error("create", new { title = "超过限制", parentId = depth4 }, "maximum_depth");
            await Error("move", new { taskId = group, parentId = sameName }, "invalid_move");
            Result(await Call("move", new { taskId = sameName, parentId = (int?)null }));
            Check((await database.GetTaskByIdAsync(sameName))!.ParentId is null, "显式 null 应移动到顶层。");
            var completionsBefore = (await database.GetCompletionRecordsOnAsync(AppTime.Today)).Count;
            var completed = await Task.WhenAll(Enumerable.Range(0, 8).Select(_ => Call("complete", new { taskId = sameName, completed = true })));
            Check(completed.All(response => response.Ok), "并发完成请求应成功且幂等。");
            Check((await database.GetCompletionRecordsOnAsync(AppTime.Today)).Count == completionsBefore + 1, "重复完成不能新增重复完成历史。");
            Result(await Call("complete", new { taskId = sameName, completed = false }));
            Check((await database.GetCompletionRecordsOnAsync(AppTime.Today)).Count == completionsBefore + 1, "取消完成应保留历史。");
            var image = new TaskImage { TaskId = leaf, FileName = "test.png", Data = new byte[] { 1, 2, 3 }, Thumbnail = new byte[] { 4 } };
            await database.AddTaskImageAsync(image);
            Result(await Call("delete", new { taskId = group }));
            Check(await database.GetTaskByIdAsync(leaf) is null, "删除分组应包含全部子项。");
            Check((await database.GetRecycleEntriesAsync()).Count == 4, "四个节点应在同一回收批次。");
            await Error("restore", new { taskId = leaf }, "restore_root_required");
            Result(await Call("delete", new { taskId = project }));
            await Error("restore", new { taskId = group }, "parent_not_found");
            Check(await database.GetTaskByIdAsync(group) is null, "恢复失败应整体回滚。");
            Result(await Call("restore", new { taskId = project }));
            Result(await Call("restore", new { taskId = group }));
            Check((await database.GetTaskByIdAsync(leaf))!.ParentId == group, "恢复应保留所有 ID 与父子关系。");
            Check((await database.GetTaskImageAsync(leaf, image.Id)).Data.SequenceEqual(image.Data), "恢复应保留附件原始内容。");
            await Error("restore", new { taskId = group }, "not_in_trash");
            var activities = await database.SearchActivityRecordsAsync(AppTime.Today, AppTime.Today, "", "all", false);
            Check(activities.Any(item => item.ActivityType == TaskActivityType.Restored) && activities.Any(item => item.ActivityType == TaskActivityType.Deleted), "恢复与删除必须保留活动历史。");
            // 已完成父级在恢复未完成孩子后重新打开。
            Result(await Call("delete", new { taskId = group }));
            Result(await Call("complete", new { taskId = project, completed = true }));
            Result(await Call("restore", new { taskId = group }));
            Check(!(await database.GetTaskByIdAsync(project))!.IsCompleted, "恢复未完成分支必须重新打开祖先。");
            // 原父级移动后，恢复必须重新检查整个分支的高度。
            var other = await Create("其他项目");
            var otherChild = await Create("其他分组", other);
            Result(await Call("delete", new { taskId = group }));
            Result(await Call("move", new { taskId = project, parentId = otherChild }));
            await Error("restore", new { taskId = group }, "maximum_depth");
            Result(await Call("restore", new { taskId = group, parentId = (int?)null }));
            Check((await database.GetTaskByIdAsync(group))!.ParentId is null, "应支持明确恢复到新父级。");
            var promote = await Create("提升父级");
            var promoted = await Create("提升子项", promote);
            await database.DeleteTaskAsync((await database.GetTaskByIdAsync(promote))!, TaskDeleteMode.PromoteChildren);
            Result(await Call("restore", new { taskId = promote }));
            Check((await database.GetTaskByIdAsync(promoted))!.ParentId is null, "恢复提升模式删除的父级不得偷移回已经保留的子项。");
            var creates = await Task.WhenAll(Enumerable.Range(0, 12).Select(i => Create("并发 " + i)));
            Check(creates.Distinct().Count() == 12, "并发新增必须返回唯一 ID。");
            Check(changes > 20, "CLI 业务操作必须触发界面共用的数据变更事件。");
            var webTasks = Result(await bridge.ProcessRequestAsync(new WebBridgeRequest { Id = "ui", Method = "tasks.options" }));
            Check(webTasks.EnumerateArray().Any(item => item.GetProperty("id").GetInt32() == leaf), "网页业务查询应立即看到 CLI 恢复的数据。");

            if (runIpc)
            using (var server = new AutomationPipeServer(directory, bridge.ProcessRequestAsync))
            {
                async Task<WebBridgeResponse> Pipe(string json)
                {
                    using var client = new NamedPipeClientStream(".", AutomationProtocol.PipeName(directory), PipeDirection.InOut, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                    using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                    await client.ConnectAsync(timeout.Token);
                    await AutomationProtocol.WriteAsync(client, json, timeout.Token);
                    return JsonSerializer.Deserialize<WebBridgeResponse>(await AutomationProtocol.ReadAsync(client, timeout.Token), AutomationProtocol.Json)!;
                }
                var info = Result(await Pipe("{\"id\":\"pipe\",\"method\":\"automation.info\",\"params\":{}}"));
                Check(info.GetProperty("databasePath").GetString() == database.DatabasePath, "IPC 必须指向指定的隔离数据库。");
                Check((await Pipe("broken json")).Error?.Code == "invalid_json", "无效 JSON 应有结构化错误且不终止服务器。");
                Check((await Pipe("{\"id\":\"timer\",\"method\":\"pomodoro.command\",\"params\":{}}")).Error?.Code == "method_not_found", "IPC 不得开放计时器命令。");
                Check((await Pipe("{\"id\":\"dup\",\"method\":\"automation.get\",\"params\":{\"taskId\":1,\"taskId\":2}}")).Error?.Code == "invalid_params", "重复 JSON 参数必须拒绝。");
                if (cliPath is not null)
                {
                    async Task<(int Code, JsonElement Json)> Cli(string? input, params string[] arguments)
                    {
                        var start = new ProcessStartInfo(Path.GetFullPath(cliPath))
                        {
                            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true,
                            RedirectStandardError = true, RedirectStandardInput = true,
                            StandardOutputEncoding = Encoding.UTF8, StandardInputEncoding = new UTF8Encoding(false)
                        };
                        start.ArgumentList.Add("--data-directory"); start.ArgumentList.Add(directory);
                        foreach (var argument in arguments) start.ArgumentList.Add(argument);
                        using var process = Process.Start(start)!;
                        if (input is not null) await process.StandardInput.WriteAsync(input);
                        process.StandardInput.Close();
                        var stdout = process.StandardOutput.ReadToEndAsync();
                        var stderr = process.StandardError.ReadToEndAsync();
                        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
                        Check(string.IsNullOrWhiteSpace(await stderr), "CLI 不应向 stderr 输出非结构化异常。");
                        return (process.ExitCode, JsonDocument.Parse(await stdout).RootElement.Clone());
                    }
                    var query = await Cli(null, "projects", "list");
                    Check(query.Code == 0 && query.Json.GetProperty("ok").GetBoolean(), "CLI 子进程应查询成功并退出 0。");
                    var unicode = await Cli("{\"method\":\"automation.create\",\"params\":{\"title\":\"命令行 🍅\\n中文详细说明\"}}", "request", "--json", "-");
                    Check(unicode.Code == 0 && unicode.Json.GetProperty("result").GetProperty("content").GetString() == "命令行 🍅\n中文详细说明", "真实 stdin 应无损接受 UTF-8 JSON。");
                    var invalid = await Cli(null, "tasks", "get", "--id", "-10");
                    Check(invalid.Code == 3 && !invalid.Json.GetProperty("ok").GetBoolean(), "业务校验错误退出码应为 3。");
                    var malformed = await Cli("{bad", "request", "--json", "-");
                    Check(malformed.Code == 2, "JSON 输入错误退出码应为 2。");
                    var unknown = await Cli(null, "tasks", "wipe");
                    Check(unknown.Code == 2, "未知命令退出码应为 2。");
                }
                server.Dispose();
                await server.Completion.WaitAsync(TimeSpan.FromSeconds(5));
            }
            Console.WriteLine($"PASS: 自动化业务 / 回收站 {checks} 项断言通过（隔离临时数据库，IPC：{runIpc}，真实 CLI 子进程：{runIpc && cliPath is not null}）。");
        }
        finally
        {
            await database.CloseAsync();
            // 只清理由本测试生成的 GUID 目录。
            Directory.Delete(directory, recursive: true);
        }
    }
}
