using System.Linq;
using SQLite;
using Taskato.Models;

namespace Taskato.Services
{
    /// <summary>
    /// 数据库服务 — 负责 SQLite 数据库的初始化、CRUD 操作
    /// 数据库文件存放在 exe 同级的 Data 子目录下，方便迁移（用户要求）
    /// </summary>
    public partial class DatabaseService
    {
        /// <summary>
        /// SQLite 异步连接实例（线程安全）
        /// </summary>
        private readonly SQLiteAsyncConnection _db;

        /// <summary>
        /// 数据库文件的完整路径（供外部读取，例如备份/迁移时使用）
        /// </summary>
        public string DatabasePath { get; }

        /// <summary>
        /// 构造函数 — 初始化数据库连接
        /// 数据库文件路径 = exe所在目录/Data/taskato.db
        /// </summary>
        public DatabaseService(string? databasePath = null, Func<DateTime>? goalClock = null)
        {
            _goalClock = goalClock ?? (() => AppTime.Now);
            if (string.IsNullOrWhiteSpace(databasePath))
            {
                // 默认仍使用 exe 同级 Data 目录；可注入路径仅用于自动化测试和安全预览。
                var baseDir = AppDomain.CurrentDomain.BaseDirectory;
                var dataDir = System.IO.Path.Combine(baseDir, "Data");
                if (!System.IO.Directory.Exists(dataDir))
                    System.IO.Directory.CreateDirectory(dataDir);

                DatabasePath = System.IO.Path.Combine(dataDir, "taskato.db");
            }
            else
            {
                DatabasePath = System.IO.Path.GetFullPath(databasePath);
                var dataDir = System.IO.Path.GetDirectoryName(DatabasePath);
                if (!string.IsNullOrWhiteSpace(dataDir))
                    System.IO.Directory.CreateDirectory(dataDir);
            }

            _db = new SQLiteAsyncConnection(DatabasePath);
        }

        /// <summary>
        /// 初始化数据库 — 创建表结构（如果表已存在则不会重复创建）
        /// 应在应用启动时调用一次
        /// </summary>
        public async Task InitializeAsync()
        {
            await _db.CreateTableAsync<TaskItem>();
            await _db.CreateTableAsync<TaskImage>();
            await _db.CreateTableAsync<TaskRecycleEntry>();
            await _db.CreateTableAsync<TaskCompletionRecord>();

            // 数据库迁移：为旧数据库添加 LastModifiedAt 列
            var colCheck = await _db.ExecuteScalarAsync<int>(
                "SELECT COUNT(*) FROM pragma_table_info('TaskItems') WHERE name='LastModifiedAt'");
            if (colCheck == 0)
            {
                await _db.ExecuteAsync("ALTER TABLE TaskItems ADD COLUMN LastModifiedAt TEXT NOT NULL DEFAULT '0001-01-01 00:00:00'");
            }

            var durationColCheck = await _db.ExecuteScalarAsync<int>(
                "SELECT COUNT(*) FROM pragma_table_info('TaskItems') WHERE name='CompletionDurationMinutes'");
            if (durationColCheck == 0)
            {
                await _db.ExecuteAsync("ALTER TABLE TaskItems ADD COLUMN CompletionDurationMinutes INTEGER");
            }

            var parentIdColCheck = await _db.ExecuteScalarAsync<int>(
                "SELECT COUNT(*) FROM pragma_table_info('TaskItems') WHERE name='ParentId'");
            if (parentIdColCheck == 0)
            {
                await _db.ExecuteAsync("ALTER TABLE TaskItems ADD COLUMN ParentId INTEGER");
            }

            var notesColCheck = await _db.ExecuteScalarAsync<int>(
                "SELECT COUNT(*) FROM pragma_table_info('TaskItems') WHERE name='Notes'");
            if (notesColCheck == 0)
            {
                await _db.ExecuteAsync("ALTER TABLE TaskItems ADD COLUMN Notes TEXT NOT NULL DEFAULT ''");
            }

            var statusColCheck = await _db.ExecuteScalarAsync<int>(
                "SELECT COUNT(*) FROM pragma_table_info('TaskItems') WHERE name='Status'");
            if (statusColCheck == 0)
            {
                await _db.ExecuteAsync("ALTER TABLE TaskItems ADD COLUMN Status INTEGER NOT NULL DEFAULT 0");
            }

            // Notes 曾被错误设计成第二份任务内容。先无损合并再清空，使迁移可重复执行且不会二次追加。
            await _db.ExecuteAsync(@"
                UPDATE TaskItems
                SET Title = CASE
                        WHEN TRIM(Title) = '' THEN Notes
                        WHEN Title = Notes THEN Title
                        ELSE Title || CHAR(10) || Notes
                    END,
                    Notes = ''
                WHERE Notes IS NOT NULL AND TRIM(Notes) <> ''");

            await _db.ExecuteAsync(
                "CREATE INDEX IF NOT EXISTS IX_TaskItems_ParentId ON TaskItems(ParentId)");
            await MigrateLegacyCompletionRecordsAsync();
            await InitializeActivityRecordsAsync();
            await InitializeFocusAnalyticsAsync();
            await _db.CreateTableAsync<PomodoroTimelineRecord>();
            await InitializeProgressRecordsAsync();
            await _db.CreateTableAsync<TaskGoal>();
            await _db.CreateTableAsync<DailyReportRow>();
            await CheckDailyReportsAsync();
        }

        /// <summary>
        /// 全局数据变更事件 — 当添加、更新或删除任务时触发
        /// 用于通知各个界面（如主页和历史列表）同步刷新数据
        /// </summary>
        public event Action? OnDataChanged;

        public Task CloseAsync() => _db.CloseAsync();

        public Task CreateBackupCopyAsync(string destinationPath) =>
            _db.BackupAsync(destinationPath, "main");

        // ==================== 任务的 CRUD 操作 ====================

        /// <summary>
        /// 添加一条新任务到数据库
        /// </summary>
        /// <param name="task">任务对象（Id 会自动生成）</param>
        /// <returns>受影响的行数</returns>
        public async Task<int> AddTaskAsync(TaskItem task)
        {
            var result = 0;
            await _db.RunInTransactionAsync(connection =>
            {
                task.OrderIndex = GetPreviousSiblingOrder(connection, task.ParentId, task.Priority);
                result = connection.Insert(task);
                if (result > 0)
                {
                    InsertActivityRecord(
                        connection,
                        task,
                        TaskActivityType.Created,
                        "创建为顶级任务",
                        task.CreatedAt,
                        CreatedActivitySourceKey(task.Id));
                }
            });
            if (result > 0) OnDataChanged?.Invoke(); // 触发全局刷新通知
            return result;
        }

        /// <summary>
        /// 更新任务内容（支持标题、完成状态、优先级、排序索引的全量更新）
        /// </summary>
        public async Task<int> UpdateTaskAsync(TaskItem task)
        {
            var result = 0;
            await RunTaskTransactionAsync(connection =>
            {
                var storedTask = connection.Find<TaskItem>(task.Id);
                if (storedTask is null) return;

                var changes = new List<string>();
                if (!string.Equals(storedTask.Title, task.Title, StringComparison.Ordinal))
                    changes.Add($"标题由“{storedTask.Title}”改为“{task.Title}”");
                if (storedTask.Priority != task.Priority)
                    changes.Add($"优先级由 {storedTask.Priority} 调整为 {task.Priority}");
                if (!string.Equals(storedTask.Notes, task.Notes, StringComparison.Ordinal))
                    changes.Add("迁移旧版任务内容");

                task.LastModifiedAt = DateTime.Now;
                result = connection.Update(task);
                if (result > 0 && changes.Count > 0)
                {
                    var tasks = connection.Table<TaskItem>().ToList();
                    InsertActivityRecord(
                        connection,
                        task,
                        TaskActivityType.Updated,
                        string.Join("；", changes),
                        task.LastModifiedAt,
                        depthSnapshot: GetDepth(tasks, task.Id));
                }
            });
            
            if (result > 0) OnDataChanged?.Invoke(); // 触发全局刷新通知
            return result;
        }

        /// <summary>
        /// 标记任务完成，并记录完成时间与可选耗时。
        /// </summary>
        public async Task<int> CompleteTaskAsync(TaskItem task, DateTime completedAt, int? durationMinutes)
        {
            var result = await CompleteTaskWithHierarchyValidationAsync(
                task,
                completedAt,
                durationMinutes,
                CompletionTrigger.Manual);
            return result.Succeeded ? 1 : 0;
        }

        /// <summary>
        /// 删除指定任务
        /// </summary>
        /// <param name="task">要删除的任务对象</param>
        /// <returns>受影响的行数</returns>
        public async Task<int> DeleteTaskAsync(TaskItem task)
        {
            return await DeleteTaskAsync(task, TaskDeleteMode.DeleteBranch);
        }

        /// <summary>
        /// 获取今日创建的所有任务
        /// 排序规则：1. 优先级降序；2. 手动排序索引升序；3. 创建时间降序
        /// </summary>
        /// <returns>今日任务列表</returns>
        public async Task<List<TaskItem>> GetTodayTasksAsync()
        {
            var todayStart = AppTime.ToStorage(AppTime.Today);              // 今天 00:00:00

            // 获取条件：“今天创建的任务 (无论是否完成) + 过去未完成的任务”
            // 排序规则：1. 优先级降序；2. 手动排序索引升序；3. 创建时间降序
            return await _db.Table<TaskItem>()
                .Where(t => t.CreatedAt >= todayStart || t.IsCompleted == false)
                .OrderByDescending(t => t.Priority)     // 级别高在前
                .ThenBy(t => t.OrderIndex)               // 拖拽序号越小越靠前
                .ThenByDescending(t => t.CreatedAt)      // 最后按时间倒序
                .ToListAsync();
        }

        /// <summary>
        /// 按条件查询历史任务（用于历史查询窗体）
        /// 支持状态筛选、多字段排序、等级优先
        /// </summary>
        public async Task<List<TaskItem>> SearchTasksAsync(
            DateTime startDate, DateTime endDate, string keyword = "",
            int statusFilter = 0, string sortField = "CreatedAt",
            bool sortDesc = true, bool priorityFirst = false)
        {
            var startDateTime = AppTime.ToStorage(startDate.Date);
            var endDateTime = AppTime.ToStorage(endDate.Date.AddDays(1));

            var query = _db.Table<TaskItem>()
                .Where(t => t.CreatedAt >= startDateTime && t.CreatedAt < endDateTime);

            var results = await query.ToListAsync();

            // 关键词筛选
            if (!string.IsNullOrWhiteSpace(keyword))
                results = results.Where(t => t.Title.Contains(keyword, StringComparison.OrdinalIgnoreCase)).ToList();

            // 状态筛选
            if (statusFilter == 1)
                results = results.Where(t => !t.IsCompleted).ToList();
            else if (statusFilter == 2)
                results = results.Where(t => t.IsCompleted).ToList();

            // 排序
            results = ApplySort(results, sortField, sortDesc, priorityFirst);
            return results;
        }

        /// <summary>
        /// 查询指定日期内完成的所有任务（不限创建日期）
        /// </summary>
        public async Task<List<TaskItem>> GetTasksCompletedOnAsync(DateTime date)
        {
            var dayStart = AppTime.ToStorage(date.Date);
            var dayEnd = AppTime.ToStorage(date.Date.AddDays(1));
            return await _db.Table<TaskItem>()
                .Where(t => t.CompletedAt >= dayStart && t.CompletedAt < dayEnd)
                .ToListAsync();
        }

        /// <summary>
        /// 查询所有未完成任务（用于每日总结补充任务，不限制创建日期）
        /// </summary>
        public async Task<List<TaskItem>> GetUncompletedTasksAsync()
        {
            return await _db.Table<TaskItem>()
                .Where(t => !t.IsCompleted)
                .ToListAsync();
        }

        private static List<TaskItem> ApplySort(List<TaskItem> tasks, string sortField, bool sortDesc, bool priorityFirst)
        {
            IOrderedEnumerable<TaskItem> ordered;
            if (priorityFirst)
            {
                ordered = sortDesc
                    ? tasks.OrderByDescending(t => t.Priority)
                    : tasks.OrderBy(t => t.Priority);
                ordered = ThenByField(ordered, sortField, sortDesc);
            }
            else
            {
                ordered = OrderByField(tasks, sortField, sortDesc);
            }
            return ordered.ToList();
        }

        private static IOrderedEnumerable<TaskItem> OrderByField(IEnumerable<TaskItem> source, string field, bool desc)
        {
            return field switch
            {
                "CompletedAt" => desc
                    ? source.OrderByDescending(t => t.CompletedAt ?? DateTime.MinValue)
                    : source.OrderBy(t => t.CompletedAt ?? DateTime.MinValue),
                "LastModifiedAt" => desc
                    ? source.OrderByDescending(t => t.LastModifiedAt)
                    : source.OrderBy(t => t.LastModifiedAt),
                _ => desc
                    ? source.OrderByDescending(t => t.CreatedAt)
                    : source.OrderBy(t => t.CreatedAt),
            };
        }

        private static IOrderedEnumerable<TaskItem> ThenByField(IOrderedEnumerable<TaskItem> source, string field, bool desc)
        {
            return field switch
            {
                "CompletedAt" => desc
                    ? source.ThenByDescending(t => t.CompletedAt ?? DateTime.MinValue)
                    : source.ThenBy(t => t.CompletedAt ?? DateTime.MinValue),
                "LastModifiedAt" => desc
                    ? source.ThenByDescending(t => t.LastModifiedAt)
                    : source.ThenBy(t => t.LastModifiedAt),
                _ => desc
                    ? source.ThenByDescending(t => t.CreatedAt)
                    : source.ThenBy(t => t.CreatedAt),
            };
        }

        /// <summary>
        /// 获取所有任务（带多级排序）
        /// </summary>
        public async Task<List<TaskItem>> GetAllTasksAsync()
        {
            return await _db.Table<TaskItem>()
                .OrderByDescending(t => t.Priority)
                .ThenBy(t => t.OrderIndex)
                .ThenByDescending(t => t.CreatedAt)
                .ToListAsync();
        }
    }
}
