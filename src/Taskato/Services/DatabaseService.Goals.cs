using SQLite;
using System.Text.Json;
using Taskato.Models;
using Taskato.Services.WebBridge;

namespace Taskato.Services
{
    // 目标日期是软件时区的自然日，不是需要转换时区的时间戳。
    [Table("TaskGoals")]
    public class TaskGoal
    {
        [PrimaryKey]
        public int TaskId { get; set; }
        public DateTime Day { get; set; }
        public bool IsExtra { get; set; }
        public bool Carried { get; set; }
        public bool CarryTomorrow { get; set; }
    }

    [Table("DailyReports")]
    internal class DailyReportRow
    {
        [PrimaryKey]
        public DateTime Day { get; set; }
        public string? Content { get; set; }
        public DateTime? RecalculatedAt { get; set; }
    }

    public sealed record GoalItem(int TaskId, string Title, bool IsExtra, bool Carried);
    public sealed record DailyReport(bool Generated, List<GoalItem> Today, List<GoalItem> Tomorrow,
        HashSet<int> CompletionIds)
    {
        [System.Text.Json.Serialization.JsonIgnore]
        public DateTime? RecalculatedAt { get; init; }
    }

    public partial class DatabaseService
    {
        private readonly Func<DateTime> _goalClock;
        private DateTime _lastReportCheck;

        // 只在零点和 17 点访问磁盘。重启和休眠后按数据库记录逐日补齐。
        public async Task CheckDailyReportsAsync()
        {
            var now = _goalClock();
            var boundary = now.Date.AddHours(now.Hour >= 17 ? 17 : 0);
            if (_lastReportCheck == boundary) return;
            await _db.RunInTransactionAsync(connection => AdvanceReports(connection, now));
            _lastReportCheck = boundary;
            OnDataChanged?.Invoke();
        }

        // 在写入前结清前一天，避免午夜后的第一次修改被记到昨天（包括跨夜打开的完成对话框）。
        private Task RunTaskTransactionAsync(Action<SQLiteConnection> change) =>
            _db.RunInTransactionAsync(connection =>
            {
                var now = _goalClock();
                var refresh = AdvanceReports(connection, now);
                change(connection);
                if (refresh)
                    SaveReport(connection, now.Date);
            });

        private static bool AdvanceReports(SQLiteConnection connection, DateTime now)
        {
            var last = connection.Table<DailyReportRow>().OrderByDescending(row => row.Day).FirstOrDefault();
            var today = now.Date;
            // 时区向前一天调整时，不覆盖已经归档的日报。
            if (last != null && last.Day > today) return false;
            for (var day = last?.Day ?? today; day < today; day = day.AddDays(1))
            {
                // 零点再检查一次，纳入 17 点以后新增的额外目标，剔除晚间已完成任务。
                connection.Execute("UPDATE TaskGoals SET CarryTomorrow = 1 WHERE Day = ?", day);
                SaveReport(connection, day);
                connection.Execute(@"DELETE FROM TaskGoals WHERE TaskId NOT IN
                    (SELECT Id FROM TaskItems WHERE IsCompleted = 0)");
                connection.Execute(@"UPDATE TaskGoals SET Day = ?, IsExtra = 0, Carried = 1,
                    CarryTomorrow = 0 WHERE Day = ?", day.AddDays(1), day);
            }

            if (last?.Day == today && last.Content != null) return true;
            if (now.Hour >= 17)
            {
                connection.Execute("UPDATE TaskGoals SET CarryTomorrow = 1 WHERE Day = ?", today);
                SaveReport(connection, today);
            }
            else if (last?.Day != today)
            {
                connection.Insert(new DailyReportRow { Day = today });
            }
            return now.Hour >= 17;
        }

        private static void SaveReport(SQLiteConnection connection, DateTime day)
        {
            // 自动更新和零点归档保留上次手动统计时间。
            connection.Execute(@"INSERT INTO DailyReports (Day, Content) VALUES (?, ?)
                ON CONFLICT(Day) DO UPDATE SET Content = excluded.Content",
                day, JsonSerializer.Serialize(BuildReport(connection, day, true)));
        }

        private static DailyReport BuildReport(SQLiteConnection connection, DateTime day, bool generated)
        {
            var tomorrow = day.AddDays(1);
            var goals = connection.Table<TaskGoal>().Where(goal => goal.Day == day || goal.Day == tomorrow).ToList();
            var tasks = connection.Query<TaskItem>(@"SELECT t.* FROM TaskItems t
                JOIN TaskGoals g ON g.TaskId = t.Id WHERE g.Day IN (?, ?)", day, tomorrow)
                .ToDictionary(task => task.Id);
            var completions = connection.Query<TaskCompletionRecord>(@"SELECT r.* FROM TaskCompletionRecords r
                LEFT JOIN TaskItems t ON t.Id = r.TaskId WHERE r.CompletedAt >= ? AND r.CompletedAt < ?
                AND (t.Id IS NULL OR (t.IsCompleted = 1 AND t.CompletedAt = r.CompletedAt))",
                AppTime.ToStorage(day), AppTime.ToStorage(tomorrow));
            var todayItems = new List<GoalItem>();
            var tomorrowItems = new List<GoalItem>();
            foreach (var goal in goals)
            {
                if (!tasks.TryGetValue(goal.TaskId, out var task)) continue;
                var title = TaskItem.FirstLine(task.Title);
                if (goal.Day == day)
                    todayItems.Add(new GoalItem(task.Id, title, goal.IsExtra, goal.Carried));
                if (!task.IsCompleted && (goal.Day == tomorrow || goal.CarryTomorrow))
                    tomorrowItems.Add(new GoalItem(task.Id, title, false, goal.CarryTomorrow));
            }
            return new DailyReport(generated, todayItems, tomorrowItems, completions.Select(r => r.Id).ToHashSet());
        }

        public async Task<DailyReport?> GetDailyReportAsync(DateTime day)
        {
            await CheckDailyReportsAsync();
            var row = await _db.FindAsync<DailyReportRow>(day.Date);
            if (row?.Content != null)
                return JsonSerializer.Deserialize<DailyReport>(row.Content)! with { RecalculatedAt = row.RecalculatedAt };
            if (day.Date != _goalClock().Date) return null;
            DailyReport? preview = null;
            await _db.RunInTransactionAsync(connection => preview = BuildReport(connection, day.Date, false));
            return preview! with { RecalculatedAt = row?.RecalculatedAt };
        }

        // 时区回退可能使已结算的日期再次成为“今天”，此时仍按历史快照统计。
        internal async Task<bool> IsReportArchivedAsync(DateTime day) =>
            day.Date < _goalClock().Date ||
            await _db.Table<DailyReportRow>().Where(row => row.Day > day.Date).CountAsync() > 0;

        internal async Task<DailyReport> RecalculateDailyReportAsync(
            DateTime day, bool isArchived, IReadOnlyList<TaskCompletionRecord> records)
        {
            day = day.Date;
            DailyReport? report = null;
            await _db.RunInTransactionAsync(connection =>
            {
                var now = _goalClock();
                if (day > now.Date)
                    throw new BridgeRequestException("future_date", "不能重新统计未来日期的日报。");

                var row = connection.Find<DailyReportRow>(day) ?? new DailyReportRow { Day = day };
                if (day == now.Date && !isArchived)
                {
                    // 17 点前只更新预览。之后沿用当前顺延标记，晚间新加的额外目标仍在零点结算。
                    var generated = AdvanceReports(connection, now);
                    report = BuildReport(connection, day, generated);
                }
                else
                {
                    // 历史只修正本日报内的顺延清单，不回写任务目标或重建后续日期。
                    var archived = row.Content == null ? null : JsonSerializer.Deserialize<DailyReport>(row.Content);
                    var completed = records.Select(record => record.TaskId).ToHashSet();
                    var tomorrow = archived?.Tomorrow
                        .Where(goal => !goal.Carried || !completed.Contains(goal.TaskId)).ToList() ?? new();
                    var completionIds = archived?.CompletionIds ?? new HashSet<int>();
                    completionIds.UnionWith(records.Select(record => record.Id));
                    report = new DailyReport(true, archived?.Today ?? new(), tomorrow, completionIds);
                }
                row.Content = report.Generated ? JsonSerializer.Serialize(report) : null;
                row.RecalculatedAt = AppTime.ToStorage(now);
                connection.InsertOrReplace(row);
                report = report with { RecalculatedAt = row.RecalculatedAt };
            });
            return report!;
        }

        public async Task<Dictionary<int, TaskGoal>> GetTaskGoalsAsync()
        {
            await CheckDailyReportsAsync();
            return (await _db.Table<TaskGoal>().ToListAsync()).ToDictionary(goal => goal.TaskId);
        }

        public async Task SetTaskGoalAsync(int taskId, int? days)
        {
            await RunTaskTransactionAsync(connection =>
            {
                var task = connection.Find<TaskItem>(taskId)
                    ?? throw new BridgeRequestException("task_not_found", "任务不存在。");
                if (!days.HasValue)
                {
                    connection.Delete<TaskGoal>(taskId);
                    return;
                }
                if (task.IsCompleted)
                    throw new BridgeRequestException("invalid_task", "已完成的任务不能设置目标。");
                var today = _goalClock().Date;
                if (days < 0 || days > (DateTime.MaxValue.Date - today).Days)
                    throw new BridgeRequestException("invalid_days", "目标天数超出有效范围。");
                connection.InsertOrReplace(new TaskGoal
                {
                    TaskId = taskId,
                    Day = today.AddDays(days.Value),
                    IsExtra = days == 0
                });
            });
            OnDataChanged?.Invoke();
        }
    }
}
