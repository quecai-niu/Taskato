using System.Text.Json;
using Taskato.Models;

namespace Taskato.Services.WebBridge;

public sealed partial class WebBridgeService
{
    public static bool IsAutomationMethod(string method) => method is
        "automation.info" or "automation.list" or "automation.get" or "automation.create" or
        "automation.rename" or "automation.move" or "automation.complete" or
        "automation.delete" or "automation.trash" or "automation.restore";

    private async Task<object> DispatchAutomationAsync(string method, JsonElement p)
    {
        var fields = method switch
        {
            "automation.info" => "",
            "automation.list" => "entity parentId projectId keyword completed offset limit",
            "automation.get" => "taskId",
            "automation.create" => "entity title parentId priority",
            "automation.rename" => "taskId title",
            "automation.move" => "taskId parentId",
            "automation.complete" => "taskId completed",
            "automation.delete" => "taskId",
            "automation.trash" => "offset limit",
            "automation.restore" => "taskId parentId",
            _ => throw new BridgeRequestException("method_not_found", "不支持的自动化方法。")
        };
        ValidateAutomationParams(p, fields);
        if (method == "automation.info")
            return new { protocolVersion = 1, processId = Environment.ProcessId, databasePath = _database.DatabasePath,
                maximumDepth = DatabaseService.MaximumTaskDepth,
                model = "taskTree: project=depth0, group=depth1, task=any node", version = "2.80" };
        if (method == "automation.trash")
        {
            var entries = await _database.GetRecycleEntriesAsync();
            return new { total = entries.Count, items = entries.Skip(PageOffset(p)).Take(PageLimit(p)).Select(entry => new
                { taskId = entry.TaskId, rootTaskId = entry.RootTaskId, entry.BatchId, entry.Path, entry.DeletedAt }) };
        }
        if (method == "automation.restore")
        {
            var ids = await _database.RestoreTaskBranchAsync(AutomationId(p), p.TryGetProperty("parentId", out _), OptionalInt(p, "parentId"));
            return new { restoredTaskIds = ids };
        }
        var tasks = PrepareTaskTree(await _database.GetTaskTreeItemsAsync());
        var entity = OptionalString(p, "entity") ?? "task";
        if (entity is not ("project" or "group" or "task"))
            throw new BridgeRequestException("invalid_params", "entity 必须是 project、group 或 task。");
        if (method == "automation.list")
        {
            IEnumerable<TaskItem> matches = tasks;
            if (entity == "project") matches = matches.Where(task => task.Depth == 0);
            if (entity == "group") matches = matches.Where(task => task.Depth == 1);
            if (p.TryGetProperty("parentId", out _))
            {
                var parent = OptionalInt(p, "parentId");
                if (parent.HasValue) FindAutomationTask(tasks, parent.Value);
                matches = matches.Where(task => task.ParentId == parent);
            }
            if (OptionalInt(p, "projectId") is int projectId)
            {
                var project = FindAutomationTask(tasks, projectId);
                if (project.Depth != 0) throw new BridgeRequestException("invalid_project", "projectId 必须指向顶层项目。");
                matches = matches.Where(task => AutomationPath(tasks, task).First().Id == projectId);
            }
            if (OptionalString(p, "keyword") is string keyword)
                matches = matches.Where(task => task.Title.Contains(keyword, StringComparison.OrdinalIgnoreCase));
            if (OptionalBool(p, "completed") is bool completed)
                matches = matches.Where(task => task.IsCompleted == completed);
            var found = matches.OrderBy(task => task.Id).ToList();
            return new { total = found.Count, offset = PageOffset(p), limit = PageLimit(p),
                items = found.Skip(PageOffset(p)).Take(PageLimit(p)).Select(task => AutomationTaskDto(tasks, task)).ToList() };
        }
        if (method == "automation.create")
        {
            var title = RequiredString(p, "title");
            if (string.IsNullOrWhiteSpace(title) || title.Length > 5000)
                throw new BridgeRequestException("invalid_title", "内容不能为空且不能超过 5000 个字符。");
            var parentId = OptionalInt(p, "parentId");
            var parent = parentId.HasValue ? FindAutomationTask(tasks, parentId.Value) : null;
            if (entity == "project" && parent is not null)
                throw new BridgeRequestException("invalid_parent", "项目必须位于顶层。");
            if (entity == "group" && (parent is null || parent.Depth != 0))
                throw new BridgeRequestException("invalid_parent", "新增分组需要指定顶层项目 parentId。");
            var created = await AddTaskAsync(p);
            var id = ((Models.BridgeDtos.TaskBridgeDto)created).Id;
            return AutomationTaskDto(PrepareTaskTree(await _database.GetTaskTreeItemsAsync()),
                (await _database.GetTaskByIdAsync(id))!);
        }
        var task = FindAutomationTask(tasks, AutomationId(p));
        switch (method)
        {
            case "automation.get": return AutomationTaskDto(tasks, task);
            case "automation.rename":
                var name = RequiredString(p, "title");
                if (string.IsNullOrWhiteSpace(name) || name.IndexOfAny(new[] { '\r', '\n' }) >= 0)
                    throw new BridgeRequestException("invalid_title", "新名称必须为非空单行文本；原详细说明会保留。");
                var lineEnd = task.Title.IndexOfAny(new[] { '\r', '\n' });
                var title = name + (lineEnd < 0 ? "" : task.Title[lineEnd..]);
                await UpdateTaskAsync(JsonSerializer.SerializeToElement(new { taskId = task.Id, title }));
                break;
            case "automation.move":
                if (!p.TryGetProperty("parentId", out _))
                    throw new BridgeRequestException("invalid_params", "移动必须显式提供 parentId；null 表示顶层。");
                await MoveTaskAsync(p);
                break;
            case "automation.complete":
                if (!p.TryGetProperty("completed", out _))
                    throw new BridgeRequestException("invalid_params", "必须显式提供 completed=true 或 false。");
                await ToggleTaskAsync(p);
                break;
            case "automation.delete":
                var affected = await DeleteTaskAsync(p);
                return new { deletedRootId = task.Id, recycle = true, result = affected };
        }
        tasks = PrepareTaskTree(await _database.GetTaskTreeItemsAsync());
        return AutomationTaskDto(tasks, FindAutomationTask(tasks, task.Id));
    }

    private static TaskItem FindAutomationTask(List<TaskItem> tasks, int id) => tasks.Find(task => task.Id == id)
        ?? throw new BridgeRequestException("task_not_found", $"任务 ID {id} 不存在或已进入回收站。");

    private static List<TaskItem> AutomationPath(List<TaskItem> tasks, TaskItem task)
    {
        var path = new List<TaskItem> { task };
        var visited = new HashSet<int> { task.Id };
        while (task.ParentId is int parentId && visited.Add(parentId) && tasks.Find(item => item.Id == parentId) is { } parent)
        { path.Insert(0, parent); task = parent; }
        return path;
    }

    private static object AutomationTaskDto(List<TaskItem> tasks, TaskItem task)
    {
        var path = AutomationPath(tasks, task);
        return new { task.Id, title = TaskItem.FirstLine(task.Title), content = task.Title, task.ParentId,
            depth = path.Count - 1, role = path.Count == 1 ? "project" : path.Count == 2 ? "group" : "task",
            projectId = path[0].Id, groupId = path.Count > 1 ? (int?)path[1].Id : null,
            path = string.Join(" / ", path.Select(item => TaskItem.FirstLine(item.Title))),
            pathIds = path.Select(item => item.Id).ToArray(), task.IsCompleted, task.Priority,
            childIds = tasks.Where(item => item.ParentId == task.Id).Select(item => item.Id).ToArray(),
            task.CreatedAt, task.LastModifiedAt };
    }

    private static int AutomationId(JsonElement p) => RequiredInt(p, "taskId");
    private static int PageOffset(JsonElement p) => OptionalInt(p, "offset") ?? 0;
    private static int PageLimit(JsonElement p) => OptionalInt(p, "limit") ?? 100;

    private static void ValidateAutomationParams(JsonElement p, string fields)
    {
        if (p.ValueKind != JsonValueKind.Object) throw new BridgeRequestException("invalid_params", "params 必须是 JSON 对象。");
        var allowed = fields.Split(' ', StringSplitOptions.RemoveEmptyEntries).ToHashSet(StringComparer.Ordinal);
        var seen = new HashSet<string>();
        foreach (var property in p.EnumerateObject())
        {
            var name = property.Name;
            var value = property.Value;
            if (!allowed.Contains(name) || !seen.Add(name))
                throw new BridgeRequestException("invalid_params", $"未知或重复参数：{name}");
            var valid = name switch
            {
                "taskId" or "projectId" => value.TryPositiveId(),
                "parentId" => value.ValueKind == JsonValueKind.Null || value.TryPositiveId(),
                "priority" => value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var n) && n is >= 0 and <= 3,
                "offset" => value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var n) && n >= 0,
                "limit" => value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var n) && n is >= 1 and <= 200,
                "completed" => value.ValueKind is JsonValueKind.True or JsonValueKind.False,
                _ => value.ValueKind == JsonValueKind.String
            };
            if (!valid) throw new BridgeRequestException("invalid_params", $"参数类型或范围无效：{name}");
        }
    }
}

internal static class AutomationJsonValidation
{
    internal static bool TryPositiveId(this JsonElement value) => value.ValueKind == JsonValueKind.Number &&
        value.TryGetInt32(out var id) && id > 0;
}
