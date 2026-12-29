using System.Globalization;
using System.IO;
using System.Text;
using System.Text.Json;
using Taskato.Models;
using Taskato.Models.BridgeDtos;
using Taskato.ViewModels;

namespace Taskato.Services.WebBridge
{
    /// <summary>
    /// 每日总结与活动历史协议。集中维护统计口径和导出格式，避免与任务写操作互相耦合。
    /// </summary>
    public sealed partial class WebBridgeService
    {
        private async Task<object> GetSummaryAsync(JsonElement parameters, bool recalculate = false)
        {
            var date = OptionalDate(parameters, "date") ?? AppTime.Today;
            if (recalculate && !DateTime.TryParseExact(RequiredString(parameters, "date"), "yyyy-MM-dd",
                    CultureInfo.InvariantCulture, DateTimeStyles.None, out date))
                throw new BridgeRequestException("invalid_date", "请选择有效的日报日期。");
            if (recalculate && date > AppTime.Today)
                throw new BridgeRequestException("future_date", "不能重新统计未来日期的日报。");
            return (await LoadSummaryAsync(date, recalculate)).Data;
        }

        private async Task<(object Data, string Text)> LoadSummaryAsync(DateTime date, bool recalculate = false)
        {
            var report = await _database.GetDailyReportAsync(date);
            var isArchived = report?.Generated == true && await _database.IsReportArchivedAsync(date);
            var viewModel = new DailySummaryViewModel(_database, date);
            await viewModel.LoadSummaryAsync(isArchived ? report?.CompletionIds : null);
            var focus = await _database.GetPomodoroAnalyticsAsync("day", date);
            var focusDurationMinutes = (int)Math.Round(focus.TotalSeconds / 60d, MidpointRounding.AwayFromZero);
            var progressRecords = await _database.GetProgressRecordsForDateAsync(date);
            var existingTaskIds = (await _database.GetTaskTreeItemsAsync())
                .Select(task => task.Id)
                .ToHashSet();
            var progressDurationMinutes = progressRecords.Sum(record => record.DurationMinutes);
            var taskDurationMinutes = viewModel.TotalDurationMinutes;
            var totalDurationMinutes = taskDurationMinutes + progressDurationMinutes;
            if (recalculate)
                report = await _database.RecalculateDailyReportAsync(date, isArchived,
                    viewModel.CompletionGroups.SelectMany(group => group.Records).ToList());
            var goalReport = report == null ? null : BuildGoalReport(report, viewModel);
            var progressItems = progressRecords.Select(record => ToProgressDto(record, existingTaskIds)).ToList();
            var focusDurationDisplay = FormatDuration(focusDurationMinutes);
            var progressDurationDisplay = FormatDuration(progressDurationMinutes);
            var summaryText = BuildSummaryText(viewModel, goalReport, focusDurationDisplay,
                progressDurationDisplay, progressItems);
            var data = new
            {
                date = date.ToString("yyyy-MM-dd"),
                recalculatedAt = report?.RecalculatedAt,
                goalReport,
                summaryText,
                viewModel.SummaryLine,
                viewModel.CompletedCount,
                viewModel.LeafCompletedCount,
                viewModel.ParentAchievementCount,
                viewModel.HighPriorityCompleted,
                focusDurationMinutes,
                focusDurationDisplay,
                taskDurationMinutes,
                taskDurationDisplay = viewModel.TotalDurationDisplay,
                totalDurationMinutes,
                totalDurationDisplay = FormatDuration(totalDurationMinutes),
                progressCount = progressRecords.Count,
                progressDurationMinutes,
                progressDurationDisplay,
                progressRecords = progressItems,
                groups = viewModel.CompletionGroups.Select(group => new
                {
                    group.TopLevelTaskId,
                    Title = TaskItem.FirstLine(group.Title),
                    records = group.Records.Select(record => new
                    {
                        record.TaskId,
                        TitleSnapshot = TaskItem.FirstLine(record.TitleSnapshot),
                        PathSnapshot = TaskItem.DisplayPath(record.PathSnapshot),
                        record.DepthSnapshot,
                        record.PrioritySnapshot,
                        record.KindDisplay,
                        record.CompletedAt,
                        record.DurationDisplay,
                        exists = record.CurrentTask is not null
                    })
                })
            };
            return (data, summaryText);
        }

        private static object BuildGoalReport(DailyReport report, DailySummaryViewModel summary)
        {
            var completed = summary.CompletionGroups.SelectMany(group => group.Records)
                .DistinctBy(record => record.TaskId).ToDictionary(record => record.TaskId);
            var planned = report.Today.Where(goal => !goal.IsExtra).ToList();
            var plannedIds = planned.Select(goal => goal.TaskId).ToHashSet();
            var done = plannedIds.Count(completed.ContainsKey);
            return new
            {
                report.Generated,
                completionRate = planned.Count == 0 ? (int?)null : (int)Math.Round(100d * done / planned.Count, MidpointRounding.AwayFromZero),
                completedCount = done,
                planned = planned.Select(goal => new
                {
                    goal.TaskId, goal.Title, goal.Carried, completed = completed.ContainsKey(goal.TaskId)
                }).ToList(),
                extraCompleted = completed.Values.Where(record => !plannedIds.Contains(record.TaskId))
                    .Select(record => new { record.TaskId, title = TaskItem.FirstLine(record.TitleSnapshot) }).ToList(),
                extraPending = report.Today.Where(goal => goal.IsExtra && !completed.ContainsKey(goal.TaskId)).ToList(),
                report.Tomorrow
            };
        }

        private async Task<object> GetSummaryCandidatesAsync()
        {
            var candidateIds = (await _database.GetUncompletedLeafTasksAsync()).Select(task => task.Id).ToHashSet();
            var tasks = PrepareTaskTree(await _database.GetTaskTreeItemsAsync());
            return tasks.Where(task => candidateIds.Contains(task.Id)).Select(ToTaskDto).ToList();
        }

        private async Task<object> BackfillTaskAsync(JsonElement parameters)
        {
            var task = await FindTaskAsync(parameters);
            if (task.IsCompleted)
                throw new BridgeRequestException("already_completed", "任务已经完成，无需重复补充。");
            var date = OptionalDate(parameters, "date") ?? AppTime.Today;
            if (date.Date > AppTime.Today)
                throw new BridgeRequestException("future_date", "不能为未来日期补充任务。");
            var completedAt = AppTime.ToStorage(date.Date.Add(OptionalTime(parameters, "time") ?? AppTime.Now.TimeOfDay));
            var duration = OptionalInt(parameters, "durationMinutes");
            if (duration is <= 0)
                throw new BridgeRequestException("invalid_duration", "耗时必须是大于 0 的分钟数。");
            var result = await _database.CompleteTaskWithHierarchyValidationAsync(
                task, completedAt, duration, CompletionTrigger.Backfill);
            if (!result.Succeeded)
                throw new BridgeRequestException("invalid_task", "只能补充未完成的叶子任务。");
            return new { completedTaskIds = result.CompletedTaskIds };
        }

        private async Task<object> CopySummaryAsync(JsonElement parameters)
        {
            // 复制点击时所见的正文，兼容只传日期的旧界面。
            var text = OptionalString(parameters, "text") ??
                (await LoadSummaryAsync(OptionalDate(parameters, "date") ?? AppTime.Today)).Text;
            if (!await _copySummaryText(text))
                throw new BridgeRequestException("clipboard_busy", TextClipboard.BusyMessage);
            return new { copied = true };
        }

        private async Task<object> ExportSummaryAsync(JsonElement parameters)
        {
            var date = OptionalDate(parameters, "date") ?? AppTime.Today;
            var dialog = new Microsoft.Win32.SaveFileDialog
            {
                Filter = "文本文件|*.txt",
                DefaultExt = ".txt",
                FileName = $"Taskato_每日总结_{date:yyyyMMdd}"
            };
            if (dialog.ShowDialog() != true) return new { exported = false };
            await File.WriteAllTextAsync(dialog.FileName, (await LoadSummaryAsync(date)).Text, new UTF8Encoding(true));
            return new { exported = true };
        }

        private string BuildSummaryText(DailySummaryViewModel summary, object? goalReport,
            string focusDuration, string progressDuration, IEnumerable<TaskProgressBridgeDto> progressRecords)
        {
            var builder = new StringBuilder();
            builder.AppendLine($"{summary.CurrentDate:yyyy-MM-dd} 每日总结");
            if (goalReport != null)
                AppendGoalReport(builder, JsonSerializer.SerializeToElement(goalReport, _jsonOptions));
            builder.AppendLine(summary.SummaryLine);
            builder.AppendLine(
                $"专注时长：{focusDuration}；单独记录耗时：任务 {summary.TotalDurationDisplay}，推进 {progressDuration}");
            builder.AppendLine();
            builder.AppendLine("[今日推进]");
            foreach (var progress in progressRecords)
            {
                var note = string.IsNullOrWhiteSpace(progress.Note) ? "未填写" : progress.Note;
                builder.AppendLine($"- {note}｜{progress.TaskPath}｜{progress.DurationMinutes}分钟");
            }
            foreach (var group in summary.CompletionGroups)
            {
                builder.AppendLine();
                builder.AppendLine($"[{TaskItem.FirstLine(group.Title)}]");
                foreach (var record in group.Records)
                    builder.AppendLine($"- {TaskItem.FirstLine(record.TitleSnapshot)}（{record.KindDisplay}）");
            }
            return builder.ToString();
        }

        private static void AppendGoalReport(StringBuilder builder, JsonElement report)
        {
            var rate = report.GetProperty("completionRate");
            var count = report.GetProperty("planned").GetArrayLength();
            builder.AppendLine(count == 0 ? "今日无原定目标" :
                $"今日目标完成率 {rate}%（{report.GetProperty("completedCount")}/{count}）");
            foreach (var (key, title) in new[] { ("planned", "今日目标"), ("extraCompleted", "额外完成"),
                         ("extraPending", "额外未完成"), ("tomorrow", "明日目标") })
            {
                builder.AppendLine($"[{title}]");
                var entries = report.GetProperty(key);
                if (entries.GetArrayLength() == 0) builder.AppendLine("无");
                foreach (var item in entries.EnumerateArray())
                {
                    var done = key == "extraCompleted" || (key == "planned" && item.GetProperty("completed").GetBoolean());
                    var carried = item.TryGetProperty("carried", out var flag) && flag.GetBoolean();
                    builder.AppendLine($"- [{(done ? "√" : " ")}] {item.GetProperty("title")}{(carried ? "（自动顺延）" : "")}");
                }
            }
            builder.AppendLine();
        }

        private static string FormatDuration(int totalMinutes)
        {
            if (totalMinutes <= 0) return "0分钟";
            var hours = totalMinutes / 60;
            var minutes = totalMinutes % 60;
            if (hours > 0 && minutes > 0) return $"{hours}小时{minutes}分钟";
            return hours > 0 ? $"{hours}小时" : $"{minutes}分钟";
        }

        private async Task<object> SearchHistoryAsync(JsonElement parameters)
        {
            var start = OptionalDate(parameters, "startDate") ?? AppTime.Today.AddMonths(-1);
            var end = OptionalDate(parameters, "endDate") ?? AppTime.Today;
            var tasks = await _database.SearchTasksAsync(
                start, end,
                OptionalString(parameters, "keyword") ?? string.Empty,
                OptionalInt(parameters, "statusFilter") ?? 0,
                OptionalString(parameters, "sortField") ?? "CreatedAt",
                OptionalBool(parameters, "sortDesc") ?? true,
                OptionalBool(parameters, "priorityFirst") ?? false);
            return tasks.Select(ToTaskDto).ToList();
        }

        private async Task<object> GetHistoryEventsAsync(JsonElement parameters)
        {
            var start = OptionalDate(parameters, "startDate") ?? AppTime.Today.AddMonths(-1);
            var end = OptionalDate(parameters, "endDate") ?? AppTime.Today;
            if (end < start)
                throw new BridgeRequestException("invalid_date_range", "结束日期不能早于开始日期。");

            var keyword = OptionalString(parameters, "keyword") ?? string.Empty;
            var eventFilter = OptionalString(parameters, "eventFilter") ?? "all";
            var records = await _database.SearchActivityRecordsAsync(
                start, end, keyword, eventFilter, OptionalBool(parameters, "sortDesc") ?? true);
            var existingTaskIds = (await _database.GetTaskTreeItemsAsync()).Select(task => task.Id).ToHashSet();
            return records.Select(record => ToActivityDto(record, existingTaskIds)).ToList();
        }

        private async Task<object> ExportHistoryAsync(JsonElement parameters)
        {
            var events = (IEnumerable<TaskActivityBridgeDto>)await GetHistoryEventsAsync(parameters);
            var dialog = new Microsoft.Win32.SaveFileDialog
            {
                Filter = "CSV 文件|*.csv",
                DefaultExt = ".csv",
                FileName = $"Taskato_历史任务_{AppTime.Now:yyyyMMdd_HHmmss}"
            };
            if (dialog.ShowDialog() != true) return new { exported = false };

            var csv = new StringBuilder("发生时间,事件,任务内容,说明\r\n");
            foreach (var item in events)
                csv.AppendLine($"\"{AppTime.FromStorage(item.OccurredAt):yyyy-MM-dd HH:mm:ss}\",\"{item.EventLabel}\",\"{item.Title.Replace("\"", "\"\"")}\",\"{item.Detail.Replace("\"", "\"\"")}\"");
            await File.WriteAllTextAsync(dialog.FileName, csv.ToString(), new UTF8Encoding(true));
            return new { exported = true };
        }
    }
}
