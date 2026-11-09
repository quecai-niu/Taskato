using SQLite;

namespace Taskato.Models
{
    public enum CompletionKind
    {
        LeafTask = 0,
        ParentMilestone = 1,
        TopLevelAchievement = 2
    }

    public enum CompletionTrigger
    {
        Manual = 0,
        // 仅用于识别旧版本已经写入的历史记录；新版本不再自动完成父任务。
        AutomaticCascade = 1,
        Backfill = 2,
        LegacyMigration = 3
    }

    /// <summary>
    /// 一次不可变的任务完成事实。快照字段确保任务后续改名、移动或删除时，
    /// 已生成的每日总结仍保持当时的内容。
    /// </summary>
    [Table("TaskCompletionRecords")]
    public class TaskCompletionRecord
    {
        [PrimaryKey, AutoIncrement]
        public int Id { get; set; }

        [Indexed]
        public int TaskId { get; set; }

        [Indexed]
        public int TopLevelTaskId { get; set; }

        [MaxLength(500)]
        public string TitleSnapshot { get; set; } = string.Empty;

        [MaxLength(2000)]
        public string PathSnapshot { get; set; } = string.Empty;

        [MaxLength(500)]
        public string TopLevelTitleSnapshot { get; set; } = string.Empty;

        public int DepthSnapshot { get; set; }

        public int PrioritySnapshot { get; set; }

        public CompletionKind CompletionKind { get; set; }

        public CompletionTrigger TriggerType { get; set; }

        [Indexed]
        public DateTime CompletedAt { get; set; }

        public int? DurationMinutes { get; set; }

        [Ignore]
        public TaskItem? CurrentTask { get; set; }

        // 现存任务需仍处于这一次完成状态，已删除任务继续使用完成快照。
        public bool IsActiveCompletion() => CurrentTask is null ||
            (CurrentTask.IsCompleted && CurrentTask.CompletedAt == CompletedAt);

        [Ignore]
        public double IndentWidth => DepthSnapshot * 22;

        [Ignore]
        public bool HasDuration => DurationMinutes is > 0;

        [Ignore]
        public string DurationDisplay
        {
            get
            {
                if (DurationMinutes is not > 0) return string.Empty;
                var hours = DurationMinutes.Value / 60;
                var minutes = DurationMinutes.Value % 60;
                if (hours > 0 && minutes > 0) return $"{hours}小时{minutes}分钟";
                if (hours > 0) return $"{hours}小时";
                return $"{minutes}分钟";
            }
        }

        [Ignore]
        public string KindDisplay => CompletionKind switch
        {
            CompletionKind.TopLevelAchievement => "大任务完成",
            CompletionKind.ParentMilestone => "阶段完成",
            _ => "子任务完成"
        };
    }
}
