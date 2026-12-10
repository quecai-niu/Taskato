using System;
using System.IO;
using System.Threading.Tasks;
using Taskato.Models;
using Taskato.Services;

internal static partial class Program
{
    private static async Task RunPomodoroTimelineContinuityTestsAsync()
    {
        var databasePath = Path.Combine(Path.GetTempPath(), "TaskatoTests", $"timeline-{Guid.NewGuid():N}.db");
        var database = new DatabaseService(databasePath);
        var start = new DateTimeOffset(2026, 10, 28, 9, 0, 0, TimeSpan.FromHours(8));

        async Task Start(string slotId, DateTimeOffset at, PomodoroFocusPhase phase = PomodoroFocusPhase.Work) =>
            await database.StartPomodoroPhaseAsync(slotId, "测试计时器", null, "", phase, at, phase == PomodoroFocusPhase.Work);

        async Task End(string slotId, DateTimeOffset at, PomodoroFocusPhase phase = PomodoroFocusPhase.Work, string reason = "completed") =>
            await database.EndPomodoroPhaseAsync(slotId, phase, at, reason);

        try
        {
            await database.InitializeAsync();
            foreach (var gap in new[] { 0, 59, 60, 61 })
            {
                var slot = $"gap-{gap}";
                await Start(slot, start);
                await End(slot, start.AddMinutes(10));
                await Start(slot, start.AddMinutes(10).AddSeconds(gap));
                Assert(await database.GetPreviousContinuousWorkSecondsAsync(slot, 1) == (gap < 60 ? 600 : 0),
                    $"轮次间隔 {gap} 秒必须使用暂停阈值决定是否累计。");
                Assert(await database.GetPreviousContinuousWorkSecondsAsync(slot, 2) == 600,
                    "增大阈值后应重新计算之前的连续轮次。");
                Assert(await database.GetPreviousContinuousWorkSecondsAsync(slot, 0) == 0,
                    "零阈值应从每一轮重新累计。");
            }

            const string screenshotSlot = "screenshot";
            await Start(screenshotSlot, start);
            await End(screenshotSlot, start.AddMinutes(10));
            var afterLongGap = start.AddMinutes(75);
            await Start(screenshotSlot, afterLongGap);
            await database.PausePomodoroPhaseAsync(screenshotSlot, PomodoroFocusPhase.Work, afterLongGap.AddMinutes(2));
            await database.ResumePomodoroPhaseAsync(screenshotSlot, "测试计时器", null, "", PomodoroFocusPhase.Work, afterLongGap.AddMinutes(5));
            await End(screenshotSlot, afterLongGap.AddMinutes(10));
            await Start(screenshotSlot, afterLongGap.AddMinutes(10).AddSeconds(1));
            Assert(await database.GetPreviousContinuousWorkSecondsAsync(screenshotSlot, 1) == 420,
                "长间隔之前的轮次应截断，之后的短间隔轮次应累计且扣除阶段内暂停。");
            Assert(await database.GetPreviousContinuousWorkSecondsAsync(screenshotSlot, 60) == 420,
                "超过最大阈值的长间隔必须截断累计。");

            const string restSlot = "rest-boundary";
            await Start(restSlot, start);
            await End(restSlot, start.AddMinutes(10));
            await Start(restSlot, start.AddMinutes(10), PomodoroFocusPhase.Rest);
            await End(restSlot, start.AddMinutes(15), PomodoroFocusPhase.Rest);
            await Start(restSlot, start.AddMinutes(15));
            Assert(await database.GetPreviousContinuousWorkSecondsAsync(restSlot, 1) == 0,
                "休息阶段仍应截断连续专注。");

            const string stopSlot = "stop-boundary";
            await Start(stopSlot, start);
            await End(stopSlot, start.AddMinutes(10), reason: "stopped");
            await Start(stopSlot, start.AddMinutes(10).AddSeconds(1));
            Assert(await database.GetPreviousContinuousWorkSecondsAsync(stopSlot, 1) == 0,
                "主动停止仍应截断连续专注。");

            const string pendingStopSlot = "pending-stop-boundary";
            await Start(pendingStopSlot, start);
            await End(pendingStopSlot, start.AddMinutes(10));
            await database.AppendPomodoroTimelineAsync(pendingStopSlot, "",
                new PomodoroTimelineEntry(start.AddMinutes(10), "action", "停止计时"));
            await Start(pendingStopSlot, start.AddMinutes(10).AddSeconds(1));
            Assert(await database.GetPreviousContinuousWorkSecondsAsync(pendingStopSlot, 1) == 0,
                "结束等待后主动停止仍应截断连续专注。");

            const string historySlot = "full-history";
            for (var index = 0; index < 52; index++)
            {
                var roundStart = start.AddSeconds(index * 101);
                await Start(historySlot, roundStart);
                await End(historySlot, roundStart.AddSeconds(100));
                await database.AppendPomodoroTimelineAsync(historySlot, "", new PomodoroTimelineEntry(roundStart, "action", "开始专注"));
                await database.AppendPomodoroTimelineAsync(historySlot, "", new PomodoroTimelineEntry(roundStart.AddSeconds(100), "completion", "专注时间到"));
            }
            await Start(historySlot, start.AddSeconds(52 * 101));
            Assert((await database.GetPomodoroTimelineAsync(historySlot)).Count == 100,
                "时间链应仍然只显示最近 100 条记录。");
            Assert(await database.GetPreviousContinuousWorkSecondsAsync(historySlot, 1) == 5200,
                "连续专注应从完整会话累计，不受时间链显示条数限制。");

            Console.WriteLine("PASS: 连续专注阈值、阶段边界及完整历史测试通过。");
        }
        finally
        {
            await database.CloseAsync();
            if (File.Exists(databasePath)) File.Delete(databasePath);
        }
    }
}
