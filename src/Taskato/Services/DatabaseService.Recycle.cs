using System.Text.Json;
using SQLite;
using Taskato.Models;
using Taskato.Services.WebBridge;

namespace Taskato.Services;

public partial class DatabaseService
{
    private static readonly JsonSerializerOptions RecycleJson = new() { IgnoreReadOnlyProperties = true };

    private static void ArchiveTask(SQLiteConnection connection, TaskItem task, List<TaskItem> tasks,
        string batchId, int rootTaskId, DateTime deletedAt)
    {
        connection.Insert(new TaskRecycleEntry
        {
            TaskId = task.Id, BatchId = batchId, RootTaskId = rootTaskId, DeletedAt = deletedAt,
            Path = BuildPath(tasks, task.Id), TaskJson = JsonSerializer.Serialize(task, RecycleJson)
        });
    }

    public Task<List<TaskRecycleEntry>> GetRecycleEntriesAsync() =>
        _db.Table<TaskRecycleEntry>().OrderByDescending(entry => entry.DeletedAt).ToListAsync();

    // 恢复以删除批次为单位，不会偷偷恢复另一次删除的祖先或子项。
    public async Task<IReadOnlyList<int>> RestoreTaskBranchAsync(int rootTaskId, bool replaceParent, int? parentId)
    {
        var restoredIds = new List<int>();
        await _db.RunInTransactionAsync(connection =>
        {
            var entry = connection.Find<TaskRecycleEntry>(rootTaskId)
                ?? throw new BridgeRequestException("not_in_trash", "该 ID 不在回收站中，可能已恢复。");
            if (entry.RootTaskId != rootTaskId)
                throw new BridgeRequestException("restore_root_required", $"请恢复所属删除分支的根 ID：{entry.RootTaskId}。");
            var entries = connection.Table<TaskRecycleEntry>().Where(item => item.BatchId == entry.BatchId).ToList();
            var restored = entries.Select(item => JsonSerializer.Deserialize<TaskItem>(item.TaskJson)!).ToList();
            var root = restored.Single(task => task.Id == rootTaskId);
            if (replaceParent) root.ParentId = parentId;
            var active = connection.Table<TaskItem>().ToList();
            if (restored.Any(task => active.Any(item => item.Id == task.Id)))
                throw new BridgeRequestException("id_conflict", "恢复 ID 与当前任务冲突。");
            if (root.ParentId.HasValue && !active.Any(task => task.Id == root.ParentId))
                throw new BridgeRequestException("parent_not_found", "原父任务不存在；请先恢复父级，或明确指定新的 parentId（null 为顶层）。");
            var depth = root.ParentId.HasValue ? GetDepth(active, root.ParentId.Value) + 1 : 0;
            if (depth + GetSubtreeHeight(restored, root.Id) >= MaximumTaskDepth)
                throw new BridgeRequestException("maximum_depth", "恢复后会超过最多 5 层的限制。");
            active.AddRange(restored);
            foreach (var task in restored)
            {
                task.LastModifiedAt = DateTime.Now;
                // sqlite-net 的普通 Insert 会忽略 AutoIncrement 主键；恢复必须显式写入原 ID。
                connection.Execute(@"INSERT INTO TaskItems
                    (Id, Title, CreatedAt, CompletedAt, CompletionDurationMinutes, Notes, LastModifiedAt,
                     ParentId, IsCompleted, Status, Priority, OrderIndex)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    task.Id, task.Title, task.CreatedAt, task.CompletedAt, task.CompletionDurationMinutes,
                    task.Notes, task.LastModifiedAt, task.ParentId, task.IsCompleted, task.Status, task.Priority, task.OrderIndex);
                connection.Delete<TaskRecycleEntry>(task.Id);
                InsertActivityRecord(connection, task, TaskActivityType.Restored, "从回收站恢复任务（保留原 ID、附件和历史）",
                    task.LastModifiedAt, depthSnapshot: GetDepth(active, task.Id));
                restoredIds.Add(task.Id);
            }
            RecalculateAncestorStates(connection, active, root.Id);
        });
        if (restoredIds.Count > 0) OnDataChanged?.Invoke();
        return restoredIds;
    }
}
