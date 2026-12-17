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
    }

    public sealed record GoalItem(int TaskId, string Title, bool IsExtra, bool Carried);
    public sealed record DailyReport(bool Generated, List<GoalItem> Today, List<GoalItem> Tomorrow,
        HashSet<int> CompletionIds);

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
            connection.InsertOrReplace(new DailyReportRow
            {
                Day = day,
                Content = JsonSerializer.Serialize(BuildReport(connection, day, true))
            });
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
            if (row?.Content != null) return JsonSerializer.Deserialize<DailyReport>(row.Content);
            if (day.Date != _goalClock().Date) return null;
            DailyReport? preview = null;
            await _db.RunInTransactionAsync(connection => preview = BuildReport(connection, day.Date, false));
            return preview;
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
