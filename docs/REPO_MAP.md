# Taskato 仓库地图

更新时间：2026-10-28

## 应用入口

- `src/Taskato/App.xaml.cs`：进程生命周期、依赖组装、托盘、恢复前置处理与系统休眠事件。
- `src/Taskato.Cli/Program.cs`：AI 命令行、UTF-8 JSON 标准输入、结构化输出及退出码；显式选择数据目录，不直接打开数据库。
- `src/Taskato/Services/Automation/`：按 Windows 用户和数据目录隔离的命名管道、报文限制和桌面业务入口转发。
- `src/Taskato/Views/WebShellWindow.xaml.cs`：WebView2 初始化、用户数据隔离、静态资源映射、原生窗口拖动、自动烟测和进程失败重试。
- `src/Taskato.Web/src/App.tsx`：React 应用级导航、全局浮层和错误边界。

## 前端工作区

- `src/Taskato.Web/src/components/AppChrome.tsx`：导航栏、标题栏、全局搜索和通知中心。
- `src/Taskato.Web/src/pages/WorkspacePages.tsx`：五个业务页面的稳定导出入口。
- `src/Taskato.Web/src/pages/TaskPage.tsx`：保留祖先链的层级任务树、中央新增任务页面、任务详情、推进记录时间线，以及可拖动调整运行中剩余时间的番茄钟侧栏。
- `src/Taskato.Web/src/components/TaskPicker.tsx`：统一的任务筛选与搜索选择器，供父任务、移动任务、总结补录和推进记录编辑复用。
- `src/Taskato.Web/src/components/PomodoroTimeline.tsx`：番茄钟与任务详情之间默认折叠的时间链，按计时器查询最近 100 条事件；默认简略，显示专注与休息的开始、结束及提前结束六种彩色事件，第二行显示暂停或专注、休息时长；简略模式将期间没有休息的多轮已结束专注合并为一条结束事件，累计实际专注时长，保留正在进行的新一轮和缺少时长的旧记录；可切换详细展示全部事件、任务内容及事件间隔。
- `src/Taskato.Web/src/pages/SettingsPage.tsx`：一比一承接旧版主题、番茄钟、系统、总结、提示音和飞书设置，并保留数据保护入口。
- `src/Taskato.Web/src/pages/SummaryPage.tsx`、`HistoryPage.tsx`：可独立渲染和测试的总结与历史页面。
- `src/Taskato.Web/src/pages/FocusAnalyticsPage.tsx`：按天、周、月展示番茄钟专注/休息/暂停时长热力格子与启动标记。
- `src/Taskato.Web/src/taskText.ts`：统一把任务完整内容的第一行转换为界面标题，并逐级整理任务路径。
- `src/Taskato.Web/src/ui.tsx`：页面标识、导航元数据、主题和共享按钮/刷新工具。
- `src/Taskato.Web/src/bridge/`：WebView2 客户端、浏览器 Mock 与 TypeScript 契约。
- `src/Taskato.Web/tests/`：桥接、应用框架和独立业务页面测试。

## C# 业务与桥接

- `src/Taskato/Services/DatabaseService.cs`：数据库初始化、兼容迁移和基础任务操作。
- `src/Taskato/Services/DatabaseService.TaskTree.cs`：层级任务、三态状态、级联完成、移动与删除。
- `src/Taskato/Services/DatabaseService.Recycle.cs`、`Models/TaskRecycleEntry.cs`：事务归档与整批恢复任务分支，保留 ID、附件和历史。
- `src/Taskato/Models/TaskProgressRecord.cs`、`src/Taskato/Services/DatabaseService.ProgressRecords.cs`：推进记录模型、查询、事务写入、旧番茄钟任务迁移和任务状态联动。
- `src/Taskato/Services/DatabaseService.Activity.cs`：只追加活动日志、旧数据幂等回填和查询。
- `src/Taskato/Services/DatabaseService.FocusAnalytics.cs`：番茄钟会话/连续区间持久化、恢复校正，以及专注、休息和区间空档暂停的天周月聚合查询。
- `src/Taskato/Models/PomodoroFocusRecords.cs`、`src/Taskato/Services/PomodoroFocusTracker.cs`：阶段记录模型与串行写入队列；连续运行区间记录 Working/Resting，会话内区间空档表示暂停。
- `src/Taskato/Models/PomodoroTimelineRecord.cs`、`src/Taskato/Services/DatabaseService.PomodoroTimeline.cs`、`src/Taskato/Services/WebBridge/WebBridgeService.PomodoroTimeline.cs`：只追加保存阶段、实际提醒和按钮选择，使用持久化计时器槽位隔离历史，通过 `pomodoro.timeline` 查询；不回填旧事件。
- `src/Taskato/Models/BridgeDtos/FocusAnalyticsBridgeDto.cs`、`src/Taskato/Services/WebBridge/WebBridgeService.FocusAnalytics.cs`：专注统计 DTO 与 Bridge 查询协议。
- `src/Taskato/Services/WebBridge/WebBridgeService.cs`：协议入口、白名单分发、任务与番茄钟命令，包括运行中剩余时间调整的状态与范围校验。
- `src/Taskato/Services/WebBridge/WebBridgeService.Automation.cs`：项目/分组查询别名、完整路径、严格参数校验、节点增删改与回收站；与网页共用串行业务入口和刷新事件。
- `src/Taskato/Services/WorkspaceContextService.cs`：保存 React 当前页面、任务视图模式和选中任务，为计时上下文提供经过数据库验证的具体任务；前端按所属任务分别保存多个子任务专注目标，切换任务及重启后恢复，兼容旧版单组存储并在完整任务列表加载后清理失效目标，计时归属当前详情任务。
- `src/Taskato/Services/WebBridge/WebBridgeService.Progress.cs`：推进记录查询、新增、编辑和删除协议。
- `WebBridgeService.Reporting.cs`：每日总结、独立专注时长、今日推进记录、历史和导出。
- `WebBridgeService.Settings.cs`：完整设置、提示音/飞书测试、原生文件对话框、备份恢复和本地目录能力。

## 数据安全与稳定性

- `src/Taskato/Services/DataBackupService.cs`：备份归档、校验、暂存恢复和回滚副本。
- `src/Taskato/Services/DiagnosticsService.cs`：本地崩溃日志和保留期清理。
- `src/Taskato/Services/PomodoroService.cs`：基于绝对截止时间的工作/休息计时、运行中剩余时间调整及调整后快照恢复。
- `src/Taskato/Services/PomodoroNotificationCoordinator.cs`：通知订阅、阶段去重、完成记录 Toast 协调与生命周期释放。
- `src/Taskato/Services/WindowPlacementCalculator.cs`：多屏工作区选择、屏幕断开降级与窗口边界约束。
- `src/Taskato/Models/TaskActivityRecord.cs`：不可变活动类型和事件快照。

## 验证与发布

- `src/TestProject/Program.cs`：任务树、日志、迁移、备份、桥接、窗口归位、通知生命周期、长期计时与专注统计回归测试。
- `src/TestProject/AutomationTests.cs`：隔离数据库中的 CLI 业务边界、并发、回收与附件恢复；`--automation-ipc --cli-path` 额外运行真实管道及 CLI 子进程测试。
- `scripts/build-release.ps1`：前后端验证、自包含 Windows x64 发布、真实 WebView2 烟测、便携包/安装包、校验和与清单。
- `scripts/test-webview-smoke.ps1`：以隔离数据目录启动发布程序，验证 React 根节点与本地桥接后清理运行数据。
- `installer/Taskato.iss`：Inno Setup 安装定义和 WebView2 Evergreen 检测。
- `docs/release_Taskato_20260729.md`：运行时、升级、签名和回滚边界。
