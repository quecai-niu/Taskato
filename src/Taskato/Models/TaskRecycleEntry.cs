using SQLite;

namespace Taskato.Models;

// 活动表只保存当前任务；回收表保存原始任务快照，图片与历史仍按原 ID 保留。
[Table("TaskRecycleEntries")]
public sealed class TaskRecycleEntry
{
    [PrimaryKey] public int TaskId { get; set; }
    [Indexed] public string BatchId { get; set; } = string.Empty;
    public int RootTaskId { get; set; }
    public DateTime DeletedAt { get; set; }
    public string Path { get; set; } = string.Empty;
    public string TaskJson { get; set; } = string.Empty;
}
