using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Taskato.Models;
using Taskato.Services;

internal static partial class Program
{
    private static async Task RunAppTimeTestsAsync()
    {
        var originalOffset = AppTime.OffsetMinutes;
        var directory = Path.Combine(Path.GetTempPath(), $"TaskatoTimeZone-{Guid.NewGuid():N}");
        Directory.CreateDirectory(directory);
        var database = new DatabaseService(Path.Combine(directory, "timezone.db"));
        try
        {
            var settingsPath = Path.Combine(directory, "settings.json");
            var settings = new SettingsService(settingsPath);
            Assert(settings.Config.TimeZoneOffsetMinutes == 480, "新配置时区必须默认 UTC+8。");
            File.WriteAllText(settingsPath, "{\"WorkMinutes\":30}");
            settings.Load();
            Assert(settings.Config.TimeZoneOffsetMinutes == 480, "旧配置缺少时区时必须默认 UTC+8。");
            settings.Config.TimeZoneOffsetMinutes = 345;
            Assert(settings.Save(), "时区配置应能保存。");
            Assert(new SettingsService(settingsPath).Config.TimeZoneOffsetMinutes == 345,
                "重启后必须保留四分之三小时偏移。");
            File.WriteAllText(settingsPath, "{\"TimeZoneOffsetMinutes\":900}");
            settings.Load();
            Assert(settings.Config.TimeZoneOffsetMinutes == 480, "越界配置必须回退 UTC+8。");

            AppTime.OffsetMinutes = 480;
            var instant = new DateTimeOffset(2026, 7, 29, 16, 15, 0, TimeSpan.Zero);
            var localStored = DateTime.SpecifyKind(instant.LocalDateTime, DateTimeKind.Unspecified);
            var appDate = new DateTime(2026, 7, 30);
            Assert(AppTime.FromStorage(localStored).DateTime == appDate.AddMinutes(15),
                "无偏移旧记录应按系统本地时间解释后转换到软件时区。");
            Assert(AppTime.ToStorage(appDate.AddMinutes(15)) == instant.LocalDateTime,
                "补录软件时间应转换回原有存储口径。");
            var jsonOptions = new JsonSerializerOptions();
            jsonOptions.Converters.Add(new AppDateTimeJsonConverter());
            var serialized = JsonSerializer.Serialize(localStored, jsonOptions);
            var restored = JsonSerializer.Deserialize<DateTimeOffset>(serialized);
            Assert(restored == instant && restored.Offset == TimeSpan.FromHours(8),
                "桥接时间必须携带明确偏移并保持真实发生时刻。");

            await database.InitializeAsync();
            var before = await AddTaskAsync(database, "午夜前完成");
            var inside = await AddTaskAsync(database, "午夜后完成");
            var next = await AddTaskAsync(database, "次日午夜完成");
            await database.CompleteTaskWithHierarchyValidationAsync(before,
                instant.AddMinutes(-16).LocalDateTime, 1, CompletionTrigger.Manual);
            await database.CompleteTaskWithHierarchyValidationAsync(inside,
                instant.LocalDateTime, 1, CompletionTrigger.Manual);
            await database.CompleteTaskWithHierarchyValidationAsync(next,
                instant.AddDays(1).AddMinutes(-15).LocalDateTime, 1, CompletionTrigger.Manual);
            var completions = await database.GetCompletionRecordsOnAsync(appDate);
            Assert(completions.Count == 1 && completions[0].TaskId == inside.Id,
                "每日完成记录须采用软件时区的左闭右开边界。");
            Assert((await database.GetTasksCompletedOnAsync(appDate)).Single().Id == inside.Id,
                "任务完成查询须与每日总结使用同一日期边界。");
            Assert((await database.GetCompletionRecordsBetweenAsync(appDate, appDate)).Count == 1,
                "完成记录范围查询须使用软件时区。");
            var activities = await database.SearchActivityRecordsAsync(appDate, appDate, "", "all", true);
            Assert(activities.Count == 1 && activities[0].TaskId == inside.Id,
                "历史活动查询须使用软件时区边界。");

            await database.AddProgressRecordAsync(inside.Id, "跨午夜推进",
                instant.AddMinutes(-25).LocalDateTime, instant.LocalDateTime, 25, 25,
                "manual", TaskProgressSource.Manual);
            Assert((await database.GetProgressRecordsForDateAsync(appDate)).Count == 1,
                "推进记录须归入软件时区的完成日期。");
            var task = new TaskItem { Id = 100, CreatedAt = localStored, CompletedAt = localStored, IsCompleted = true };
            Assert(CurrentTaskVisibility.GetVisibleTaskIds(new[] { task }, appDate).Contains(100),
                "今日任务须按软件时区显示。");

            var focusStart = instant.AddMinutes(-25);
            await database.StartPomodoroPhaseAsync("timezone", "时区测试", null, "", PomodoroFocusPhase.Work, focusStart, true);
            await database.EndPomodoroPhaseAsync("timezone", PomodoroFocusPhase.Work, instant.AddMinutes(5), "completed");
            var analytics = await database.GetPomodoroAnalyticsAsync(
                "day", appDate, instant.AddDays(2), includeRecordedDurations: true);
            Assert(analytics.WorkSeconds == 20 * 60 && analytics.Cells[0].StartsAt.EndsWith("+08:00"),
                "跨午夜专注必须按软件时区分割且返回正确偏移。");
            Assert(analytics.TaskDurationMinutes == 1 && analytics.ProgressDurationMinutes == 25,
                "日统计应按软件时区的完成日期分别统计任务和推进耗时。");

            var earlier = await AddTaskAsync(database, "本月较早完成");
            await database.CompleteTaskWithHierarchyValidationAsync(earlier,
                AppTime.ToStorage(appDate.AddDays(-8)), 7, CompletionTrigger.Manual);
            var nextMonthStart = AppTime.ToStorage(new DateTime(2026, 8, 1));
            await database.AddProgressRecordAsync(null, "次月午夜完成",
                nextMonthStart.AddMinutes(-11), nextMonthStart, 11, 11,
                "manual", TaskProgressSource.Manual);
            var week = await database.GetPomodoroAnalyticsAsync("week", appDate, includeRecordedDurations: true);
            var month = await database.GetPomodoroAnalyticsAsync("month", appDate, includeRecordedDurations: true);
            Assert(week.TaskDurationMinutes == 3 && week.ProgressDurationMinutes == 36,
                "周统计应使用所在自然周，包含当周的次月推进。");
            Assert(month.TaskDurationMinutes == 10 && month.ProgressDurationMinutes == 25,
                "月统计应使用所在自然月，排除次月起点的推进。");

            AppTime.OffsetMinutes = -420;
            Assert((await database.GetProgressRecordsForDateAsync(appDate)).Count == 0 &&
                   (await database.GetProgressRecordsForDateAsync(appDate.AddDays(-1))).Count == 1,
                "修改时区后历史推进应重新归日，不能改写记录。");
            analytics = await database.GetPomodoroAnalyticsAsync("day", appDate.AddDays(-1), instant.AddDays(2));
            Assert(analytics.WorkSeconds == 30 * 60, "切换时区不得改变实际专注总时长。");
            Assert(!CurrentTaskVisibility.GetVisibleTaskIds(new[] { task }, appDate).Contains(100),
                "修改时区后今日任务必须使用新的边界。");
            Console.WriteLine("PASS: 默认时区、持久化、时间转换、跨日记录与专注统计测试通过。");
        }
        finally
        {
            AppTime.OffsetMinutes = originalOffset;
            await database.CloseAsync();
            Directory.Delete(directory, true);
        }
    }
}
