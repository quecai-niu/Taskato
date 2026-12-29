using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using Taskato.Models;
using Taskato.Services;
using Taskato.Services.WebBridge;
using Taskato.ViewModels;

internal static partial class Program
{
    private static async Task RunDailyGoalTestsAsync()
    {
        var path = Path.Combine(Path.GetTempPath(), "TaskatoTests", $"goals-{Guid.NewGuid():N}.db");
        var day = AppTime.Today.AddDays(-6);
        var now = day.AddDays(-1).AddHours(10);
        var db = new DatabaseService(path, () => now);
        try
        {
            // 旧版日报表没有手动统计时间，升级后仍应支持生成和归档。
            using (var legacy = new SQLite.SQLiteConnection(path))
                legacy.Execute("CREATE TABLE DailyReports (Day INTEGER PRIMARY KEY, Content TEXT)");
            await db.InitializeAsync();
            var original = await AddTaskAsync(db, "原计划");
            var pending = await AddTaskAsync(db, "原计划未完成");
            var extra = await AddTaskAsync(db, "额外任务");
            var late = await AddTaskAsync(db, "晚间新增");
            var future = await AddTaskAsync(db, "未来任务");
            var other = await AddTaskAsync(db, "未安排任务");
            await db.SetTaskGoalAsync(original.Id, 1);
            await db.SetTaskGoalAsync(pending.Id, 1);
            await db.SetTaskGoalAsync(future.Id, 4);
            await db.SetTaskGoalAsync(other.Id, 2);
            await db.SetTaskGoalAsync(other.Id, null);
            Assert(!(await db.GetTaskGoalsAsync()).ContainsKey(other.Id), "取消后不应残留目标。");

            now = day.AddHours(16).AddMinutes(59);
            await db.SetTaskGoalAsync(extra.Id, 0);
            await db.CompleteTaskAsync(original, AppTime.ToStorage(now), 12);
            await db.CompleteTaskAsync(other, AppTime.ToStorage(now), 5);
            var preview = (await db.GetDailyReportAsync(day))!;
            Assert(!preview.Generated && preview.Today.Count == 3 && preview.Tomorrow.Count == 0,
                "17 点前只预览，昨天安排的任务转为正式目标。");
            now = day.AddHours(17);
            await db.CheckDailyReportsAsync();
            await db.CheckDailyReportsAsync();
            var generated = (await db.GetDailyReportAsync(day))!;
            Assert(generated.Generated && generated.Tomorrow.Count == 2 && generated.Tomorrow.All(item => item.Carried),
                "17 点顺延未完成的正式和额外目标，不重复生成。");
            await db.CloseAsync();
            db = new DatabaseService(path, () => now);
            await db.InitializeAsync();
            Assert((await db.GetTaskGoalsAsync())[extra.Id].CarryTomorrow, "重启不能丢失自动顺延状态。");
            now = day.AddHours(19);
            await db.CompleteTaskAsync(extra, AppTime.ToStorage(now), 9);
            await db.SetTaskGoalAsync(late.Id, 0);
            var evening = (await db.GetDailyReportAsync(day))!;
            Assert(evening.Tomorrow.Single().TaskId == pending.Id && evening.CompletionIds.Count == 3,
                "晚上补完要撤销顺延，17 点后新增的额外目标留到零点结算。");
            await db.ReopenTaskWithHierarchyRulesAsync(extra);
            Assert((await db.GetDailyReportAsync(day))!.Tomorrow.Count == 2, "晚间撤销完成要恢复顺延。");
            await db.CompleteTaskAsync(extra, AppTime.ToStorage(now.AddMinutes(5)), 10);
            now = day.AddDays(1);
            var goals = await db.GetTaskGoalsAsync();
            Assert(goals.Count == 3 && goals[late.Id].Day == now && !goals[late.Id].IsExtra &&
                   goals[late.Id].Carried && goals[future.Id].Day == day.AddDays(3),
                "跨天要将晚间额外任务转成正式目标且保持未来目标日期。");
            await db.ReopenTaskWithHierarchyRulesAsync(original);
            pending.Title = "已改名";
            await db.UpdateTaskAsync(pending);
            await db.DeleteTaskAsync(late);
            await db.CloseAsync();
            now = day.AddDays(3).AddHours(9);
            db = new DatabaseService(path, () => now);
            await db.InitializeAsync();
            Assert((await db.GetDailyReportAsync(day.AddDays(1)))!.Generated &&
                   (await db.GetDailyReportAsync(day.AddDays(2)))!.Tomorrow.Count == 2 &&
                   (await db.GetDailyReportAsync(now))!.Today.Count == 2,
                "关闭多日后应逐日补生成并在指定日期纳入未来任务。");
            var settings = new SettingsService(path + ".json");
            var vm = new MainViewModel(db, new PomodoroService(25, 5), settings, new FeishuService(settings));
            string? copiedText = null;
            using var bridge = new WebBridgeService(db, vm, settings, copySummaryText: text =>
            {
                copiedText = text;
                return Task.FromResult(true);
            });
            async Task<WebBridgeResponse> Call(string method, object args) =>
                await bridge.ProcessRequestAsync(new WebBridgeRequest
                {
                    Id = "goal", Method = method, Params = JsonSerializer.SerializeToElement(args)
                });
            var response = await Call("summary.get", new { date = day.ToString("yyyy-MM-dd") });
            Assert(response.Ok, "日报查询失败。");
            var summary = JsonSerializer.SerializeToElement(response.Result, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            var report = summary.GetProperty("goalReport");
            var previewText = summary.GetProperty("summaryText").GetString()!;
            Assert(previewText.StartsWith($"{day:yyyy-MM-dd} 每日总结{Environment.NewLine}") &&
                   previewText.Contains("今日目标完成率 50%（1/2）") &&
                   previewText.Contains("- [ ] 原计划未完成") &&
                   previewText.Contains("（自动顺延）") &&
                   previewText.Contains(summary.GetProperty("summaryLine").GetString()!) &&
                   previewText.Contains("[今日推进]"),
                "总结正文应包含当日目标、完成率、顺延状态、成果和推进记录。");
            Assert(report.GetProperty("completionRate").GetInt32() == 50 &&
                   report.GetProperty("extraCompleted").GetArrayLength() == 2 &&
                   report.GetProperty("tomorrow").GetArrayLength() == 2 &&
                   report.GetProperty("planned").EnumerateArray().Any(item => item.GetProperty("title").GetString() == "原计划未完成") &&
                   summary.GetProperty("completedCount").GetInt32() == 3,
                "历史归档应保留标题、已删除目标与完成事实，额外成果不计入原计划完成率。");
            Assert(!(await Call("tasks.setGoal", new { taskId = pending.Id, days = -1 })).Ok &&
                   !(await Call("tasks.setGoal", new { taskId = pending.Id, days = 1.5 })).Ok &&
                   !(await Call("tasks.setGoal", new { taskId = pending.Id })).Ok &&
                   !(await Call("tasks.setGoal", new { taskId = extra.Id, days = 1 })).Ok,
                "无效天数和已完成任务必须拒绝。");
            Assert((await Call("tasks.setGoal", new { taskId = pending.Id, days = 2 })).Ok,
                "右键设置未来目标失败。");
            var list = JsonSerializer.SerializeToElement((await Call("tasks.list", new { })).Result);
            foreach (var key in new[] { "tasks", "detailTasks" })
                Assert(list.GetProperty(key).EnumerateArray().Single(t => t.GetProperty("Id").GetInt32() == pending.Id)
                    .GetProperty("Goal").GetProperty("Date").GetString() == now.AddDays(2).ToString("yyyy-MM-dd"),
                    "列表与详情应同步返回目标日期。");
            async Task<JsonElement> ReadReport(DateTime date, string method = "summary.recalculate")
            {
                var result = await Call(method, new { date = date.ToString("yyyy-MM-dd") });
                Assert(result.Ok, $"日报统计失败：{result.Error?.Message}");
                return JsonSerializer.SerializeToElement(result.Result, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            }
            Assert(!(await Call("summary.recalculate", new { date = "错误日期" })).Ok &&
                   !(await Call("summary.recalculate", new { date = AppTime.Today.AddDays(1).ToString("yyyy-MM-dd") })).Ok,
                "重新统计不能将错误日期当成今天或创建未来日报。");
            await db.SetTaskGoalAsync(original.Id, 0);
            var morning = await ReadReport(now);
            Assert(!morning.GetProperty("goalReport").GetProperty("generated").GetBoolean() &&
                   morning.GetProperty("goalReport").GetProperty("tomorrow").GetArrayLength() == 0 &&
                   morning.GetProperty("recalculatedAt").GetDateTime() == AppTime.ToStorage(now),
                "17 点前重新统计只能刷新预览并记录统计时间。");
            now = now.Date.AddHours(17);
            var night = await ReadReport(now);
            Assert(night.GetProperty("goalReport").GetProperty("tomorrow").GetArrayLength() == 2,
                "17 点后手动统计应包含自动顺延的目标。");
            await db.CompleteTaskAsync(original, AppTime.ToStorage(now), 8);
            var lateExtra = await AddTaskAsync(db, "17 点后新增的目标");
            await db.SetTaskGoalAsync(lateExtra.Id, 0);
            var updated = await ReadReport(now);
            Assert(updated.GetProperty("goalReport").GetProperty("tomorrow").GetArrayLength() == 1 &&
                   updated.GetProperty("goalReport").GetProperty("extraPending").GetArrayLength() == 1,
                "重算应剔除已完成的顺延项，不提前顺延晚间新增的目标。");

            await db.DeleteTaskAsync(other);
            await db.CompleteTaskWithHierarchyValidationAsync(pending, AppTime.ToStorage(day.AddHours(15)), 6, CompletionTrigger.Backfill);
            await db.AddProgressRecordAsync(null, "补录推进", AppTime.ToStorage(day.AddHours(14)),
                AppTime.ToStorage(day.AddHours(14).AddMinutes(7)), 7, 7, "manual", TaskProgressSource.Manual);
            var laterReport = JsonSerializer.Serialize(await db.GetDailyReportAsync(day.AddDays(1)));
            var activeGoals = JsonSerializer.Serialize(await db.GetTaskGoalsAsync());
            var corrected = await ReadReport(day);
            var correctedGoals = corrected.GetProperty("goalReport");
            var correctedText = corrected.GetProperty("summaryText").GetString()!;
            Assert(correctedText.Contains("今日目标完成率 100%（2/2）") &&
                   correctedText.Contains("- [√] 原计划未完成") &&
                   correctedText.Contains("任务 33分钟，推进 7分钟") &&
                   correctedText.Contains("- 补录推进｜无所属｜7分钟"),
                "重新统计必须同步更新总结正文中的目标状态、耗时和推进明细。");
            Assert((await Call("summary.copy", new { date = day.ToString("yyyy-MM-dd"), text = previewText })).Ok &&
                   copiedText == previewText && copiedText != correctedText,
                "点击复制后，即使数据发生变化，也要逐字复制点击时页面显示的正文。");
            Assert((await Call("summary.copy", new { date = day.ToString("yyyy-MM-dd") })).Ok &&
                   copiedText == correctedText,
                "只传日期的旧版复制请求仍应得到该日完整总结。");
            Assert(correctedGoals.GetProperty("completionRate").GetInt32() == 100 &&
                   correctedGoals.GetProperty("extraCompleted").GetArrayLength() == 2 &&
                   correctedGoals.GetProperty("tomorrow").EnumerateArray().Single().GetProperty("taskId").GetInt32() == late.Id &&
                   correctedGoals.GetProperty("planned").EnumerateArray().Any(item => item.GetProperty("title").GetString() == "原计划未完成") &&
                   corrected.GetProperty("taskDurationMinutes").GetInt32() == 33 &&
                   corrected.GetProperty("progressDurationMinutes").GetInt32() == 7,
                "重算要保留历史标题、已删除和重新打开的成果，纳入补录并修正本日报顺延与耗时。");
            var repeat = await ReadReport(day);
            Assert(repeat.GetProperty("goalReport").GetRawText() == correctedGoals.GetRawText() &&
                   JsonSerializer.Serialize(await db.GetTaskGoalsAsync()) == activeGoals &&
                   JsonSerializer.Serialize(await db.GetDailyReportAsync(day.AddDays(1))) == laterReport,
                "重复统计同一历史日期不能改变实际安排或后续日报。");
            await db.ReopenTaskWithHierarchyRulesAsync(pending);
            var saved = await ReadReport(day, "summary.get");
            Assert(saved.GetProperty("goalReport").GetProperty("completionRate").GetInt32() == 100 &&
                   saved.GetProperty("recalculatedAt").GetDateTime() == AppTime.ToStorage(now),
                "重新进入历史日报应保留手动统计时间和已归档的补录结果。");
            now = day.AddHours(10);
            var afterRollback = await ReadReport(day);
            Assert(afterRollback.GetProperty("goalReport").GetRawText() == correctedGoals.GetRawText() &&
                   (await db.GetDailyReportAsync(day))!.Generated,
                "软件日期回退后，重算不能用当天预览覆盖已归档的目标和成果。");
            Console.WriteLine("PASS: 目标设置、日报生成、跨天顺延、重新统计及历史归档测试通过。");
        }
        finally
        {
            await db.CloseAsync();
            if (File.Exists(path)) File.Delete(path);
            if (File.Exists(path + ".json")) File.Delete(path + ".json");
        }
    }
}
