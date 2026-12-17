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
            using var bridge = new WebBridgeService(db, vm, settings);
            async Task<WebBridgeResponse> Call(string method, object args) =>
                await bridge.ProcessRequestAsync(new WebBridgeRequest
                {
                    Id = "goal", Method = method, Params = JsonSerializer.SerializeToElement(args)
                });
            var response = await Call("summary.get", new { date = day.ToString("yyyy-MM-dd") });
            Assert(response.Ok, "日报查询失败。");
            var summary = JsonSerializer.SerializeToElement(response.Result, new JsonSerializerOptions(JsonSerializerDefaults.Web));
            var report = summary.GetProperty("goalReport");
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
            Console.WriteLine("PASS: 目标设置、日报生成、晚间完成、离线顺延及历史归档测试通过。");
        }
        finally
        {
            await db.CloseAsync();
            if (File.Exists(path)) File.Delete(path);
            if (File.Exists(path + ".json")) File.Delete(path + ".json");
        }
    }
}
