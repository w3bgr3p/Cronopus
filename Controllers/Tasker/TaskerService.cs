using System.Net;
using System.Text;
using System.Text.Json;
using Cronopus;

namespace Cronopus;

/// <summary>
/// Маршруты:
///   GET  /tasker          — HTML страница
///   GET  /tasker/list     — список расписаний из БД
///   POST /tasker/save     — создать / обновить запись
///   POST /tasker/delete   — удалить по id
///   POST /tasker/run      — поставить в очередь count прогонов (по умолчанию 1)
///   POST /tasker/stop     — Kill процесса по id
///   GET  /tasker/output   — last_output из БД по ?id=
///   GET  /tasker/pick     — системный диалог выбора файла или каталога
///   GET  /tasker/script-params — параметры python-скрипта по ?id= или ?path=, без запуска
///   POST /tasker/args-preview  — команда запуска по несохранённому payload из модалки
/// </summary>
public sealed partial class TaskerService
{
    public string PathPrefix => "/tasker";

    private readonly DbConnectionService _dbService;
    private readonly SchedulerService    _scheduler;
    private readonly string              _wwwrootPath;

    private static string Table => DbSchema.Schedules.Name;

    private static readonly List<string> Columns = new()
    {
        "id", "name", "executor", "script_path", "args", "enabled",
        "cron", "interval_minutes", "fixed_time", "on_overlap", "max_threads",
        "status", "last_run", "last_exit", "last_output",
        "payload_schema", "payload_values",
        "runs_total", "runs_success", "schedule_tag", "last_run_id",
        "use_venv", "schedule_mode", "schedule_json", "sched_runs", "sched_started_at",
        "browser_json", "timeout_seconds"
    };

    public TaskerService(DbConnectionService dbService, SchedulerService scheduler, string wwwrootPath)
    {
        _dbService   = dbService;
        _scheduler   = scheduler;
        _wwwrootPath = wwwrootPath;
        _dbService.Connected += _ => _databaseEpoch = Guid.NewGuid().ToString("N");
    }

    public void Init() { /* таблица создаётся в SchedulerService.Init() */ }

    private async Task<bool> HandleCore(TaskerExchange context)
    {
        var path   = context.Request.Url?.AbsolutePath.ToLower() ?? "";
        var method = context.Request.HttpMethod;

        if (!path.StartsWith("/tasker")) return false;

        // HTML and its navigation must remain available when the database is unavailable.
        if (method == "GET" && path is "/tasker" or "/tasker/" or "/tasker.html")
        {
            await ServePage(context.Response);
            return true;
        }

        if (!_dbService.TryGetDb(out var db) || db == null)
        {
            context.Response.StatusCode = 503;
            await WriteJson(context.Response, new { error = "DB not connected" });
            return true;
        }

        try
        {
            if (path == "/tasker/list"    && method == "GET")         { await List(context, db);                    return true; }
            if (path == "/tasker/detail" && method == "GET") { await Detail(context, db); return true; }
            if (path == "/tasker/save"    && method == "POST")        { await Save(context, db);                    return true; }
            if (path == "/tasker/delete"  && method == "POST")        { await Delete(context, db);                  return true; }
            if (path == "/tasker/run"     && method == "POST")        { await RunNow(context, db);                  return true; }
            if (path == "/tasker/reset-attempts" && method == "POST") { await ResetAttempts(context, db); return true; }
            if (path == "/tasker/defer" && method == "POST")
            {
                var id = context.Request.QueryString["id"] ?? "";
                var (until, reason) = await ReadDefer(context.Request);
                await WriteJson(context.Response, _scheduler.DeferTask(id, until, reason));
                return true;
            }
            if ((path == "/tasker/pause" || path == "/tasker/resume") && method == "POST")
            {
                var json = await ReadJson(context.Request);
                var id = json?.GetProperty("id").GetString() ?? "";
                await WriteJson(context.Response, _scheduler.PauseTask(id, path.EndsWith("/pause")));
                return true;
            }
            if (path == "/tasker/stop"    && method == "POST")        { await Stop(context);                        return true; }
            if (path == "/tasker/output"       && method == "GET")  { await Output(context, db);    return true; }
            if (path == "/tasker/live-output"  && method == "GET")  { await LiveOutput(context);     return true; }
            if (path == "/tasker/clear-output" && method == "POST") { await ClearOutput(context, db); return true; }
            if (path == "/tasker/payload"      && method == "GET")  { await GetPayload(context, db); return true; }
            if (path == "/tasker/pick"         && method == "GET")  { await Pick(context);           return true; }
            if (path == "/tasker/payload" && method == "POST")        { await SavePayload(context, db);             return true; }
            if (path == "/tasker/process-stats" && method == "GET") { await ProcessStats(context); return true; }
            if (path == "/tasker/instances"     && method == "GET")  { await Instances(context); return true; }
            if (path == "/tasker/resources"     && method == "GET")  { await Resources(context); return true; }
            if (path == "/tasker/kill-instance" && method == "POST") { await KillInstance(context); return true; }
            if (path == "/tasker/queue"         && method == "GET")  { await QueueItems(context, db); return true; }
            if (path == "/tasker/clear-queue"   && method == "POST") { await ClearQueue(context, db); return true; }
            if (path == "/tasker/output/stream" && method == "GET")
            {
                var sid    = context.Request.QueryString["id"] ?? "";
                var events = _scheduler.GetLiveEvents(sid);
                await SseHub.SubscribeOutput(context.Native!.Response, sid, GetDisconnectToken(context),
                                             events.Count == 0 ? null : events);
                return true;
            }
            if (path == "/tasker/build"         && method == "POST") { await Build(context, db); return true; }
            if (path == "/tasker/open-file"   && method == "GET") { await OpenFile(context);   return true; }
            if (path == "/tasker/open-folder" && method == "GET") { await OpenFolder(context); return true; }
            if (path == "/tasker/scan-folder" && method == "GET") { await ScanFolder(context, db); return true; }
            if (path == "/tasker/package-scripts" && method == "GET") { await PackageScripts(context, db); return true; }
            if (path == "/tasker/config-file" && method == "GET") { await GetConfigFile(context, db); return true; }
            if (path == "/tasker/config-file" && method == "POST") { await SaveConfigFile(context); return true; }
            if (path == "/tasker/ensure-venv" && method == "POST") { await EnsureVenv(context, db); return true; }
            if (path == "/tasker/script-params" && method == "GET") { await GetScriptParams(context, db); return true; }
            if (path == "/tasker/args-preview"  && method == "POST") { await ArgsPreview(context, db); return true; }
            if (path == "/tasker/schedule-preview" && method == "POST") { await SchedulePreview(context); return true; }
            if (path == "/tasker/install/stream" && method == "GET") { await InstallStream(context, db); return true; }
            if (path == "/tasker/open-terminal" && method == "GET") { await OpenTerminal(context, db); return true; }

        }
        catch (Exception ex)
        {
            context.Response.StatusCode = ex is ArgumentException or JsonException ? 400 : ex is KeyNotFoundException ? 404 : 500;
            await WriteJson(context.Response, new { error = ex.Message });
        }

        return true;
    }

    // ── Handlers ──────────────────────────────────────────────────────────────

    private async Task List(TaskerExchange ctx, Db db)
    {
        var cols = db.GetTableColumns(Table);
        if (cols.Count == 0) { await WriteJson(ctx.Response, new List<object>()); return; }
        
        cols = cols.Where(c => c != "last_output").ToList();
        var rows = db.GetLines(string.Join(",", cols), Table, where: "\"id\" != ''");

        var tasks = RowsToList(rows, cols);
        foreach (var bas in tasks.Where(t => t.GetValueOrDefault("executor") == "bas"))
            bas.Remove("payload_values");
        foreach (var task in tasks)
            task["defer_reason"] = SchedulerService.DecodeReason(task.GetValueOrDefault("defer_reason", ""));
        await WriteJson(ctx.Response, tasks);
    }

    private static async Task<bool> ValidateBas(TaskerExchange ctx, string path, string values)
    {
        try
        {
            if (!OperatingSystem.IsWindows()) throw new ArgumentException("BAS requires Windows");
            if (values.Length > 262144) throw new ArgumentException("BAS overrides exceed 256 KiB");
            BasXmlProject.Prepare(path, string.IsNullOrWhiteSpace(values) ? "{}" : values);
            return true;
        }
        catch (Exception ex) when (ex is ArgumentException or IOException or System.Xml.XmlException or JsonException or UnauthorizedAccessException)
        {
            ctx.Response.StatusCode = 400;
            await WriteJson(ctx.Response, new { ok = false, error = ex.Message });
            return false;
        }
    }

    private async Task Save(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; await WriteJson(ctx.Response, new { error = "Invalid JSON" }); return; }

        var id = json.Value.TryGetProperty("id", out var eid) ? eid.GetString() ?? "" : "";
        if (string.IsNullOrEmpty(id)) id = Guid.NewGuid().ToString();
        ValidateId(id);
        var expected = json.Value.TryGetProperty("_revision", out var rev) ? rev.GetString() : null;
        var current = db.Get("edit_version", Table, where: $"\"id\" = '{id}'");
        if (expected != null && expected != _databaseEpoch + ":" + current)
        { ctx.Response.StatusCode = 409; await WriteJson(ctx.Response, new { error = "Task changed. Reload before saving.", code = "revision_conflict" }); return; }

        var record = new Dictionary<string, string> { { "id", id } };
        foreach (var col in Columns.Where(c => c != "id" && c != "status" && c != "last_run" && c != "last_exit" && c != "last_output"))
        {
            if (json.Value.TryGetProperty(col, out var val))
                record[col] = val.GetString() ?? "";
        }

        // upsert: проверить существование записи.
        // Запись с thrw: Query по умолчанию глотает ошибку базы, и Save отвечал ok,
        // хотя строка не легла (так было при отсутствующей таблице).
        var existing = db.Get("id", Table, where: $"\"id\" = '{id}'");
        var where = $"id='{id}'";
        var previousExecutor = string.IsNullOrEmpty(existing) ? "" : db.Get("executor", Table, where: where);
        if (record.GetValueOrDefault("executor", previousExecutor) == "bas")
        {
            record["max_threads"] = "1";
            record["args"] = "";
            record["payload_schema"] = "[]";
            if (previousExecutor != "bas" || record.ContainsKey("script_path") || record.ContainsKey("payload_values"))
            {
                var path = record.GetValueOrDefault("script_path") ?? db.Get("script_path", Table, where: where);
                var values = record.GetValueOrDefault("payload_values") ?? (previousExecutor == "bas"
                    ? BasTaskStorage.Read(db.Get("payload_values", Table, where: where)) : "{}");
                if (!await ValidateBas(ctx, path, values)) return;
                record["payload_values"] = BasTaskStorage.Protect(values);
            }
        }
        else if (previousExecutor == "bas" && !record.ContainsKey("payload_values"))
            record["payload_values"] = "";
        record["edit_version"] = Guid.NewGuid().ToString("N");
        var stage = "update";
        try
        {
            if (!string.IsNullOrWhiteSpace(existing))
            {
                var setParts = record.Where(kv => kv.Key != "id")
                                     .Select(kv => $"\"{kv.Key}\" = '{kv.Value.Replace("'", "''")}'");
                var match = expected == null ? "" : $" AND \"edit_version\" = '{current.Replace("'", "''")}'";
                var changed = db.Query($"UPDATE \"{Table}\" SET {string.Join(", ", setParts)} WHERE \"id\" = '{id}'{match} RETURNING \"id\"", thrw: true);
                if (string.IsNullOrWhiteSpace(changed)) { ctx.Response.StatusCode = 409; await WriteJson(ctx.Response, new { error = "Task changed", code = "revision_conflict" }); return; }
            }
            else
            {
                stage = "insert";
                record["status"]      = "idle";
                record["last_run"]    = "";
                record["last_exit"]   = "";
                record["last_output"] = "";
                db.InsertDic(record, Table, thrw: true);
            }
        }
        catch (Exception ex)
        {
            var e = ex is AggregateException ae ? ae.GetBaseException() : ex;
            ctx.Response.StatusCode = 500;
            await WriteJson(ctx.Response, new { ok = false, error = $"step={stage} | {e.GetType().Name}: {e.Message}" });
            return;
        }

        // Успех — это строка, прочитанная обратно, а не отсутствие исключения.
        if (string.IsNullOrWhiteSpace(db.Get("id", Table, where: $"\"id\" = '{id}'")))
        {
            ctx.Response.StatusCode = 500;
            await WriteJson(ctx.Response, new { ok = false, error = $"step=verify | row id={id} not found in \"{Table}\" after {stage}" });
            return;
        }

        // «Начать сразу» должно значить сразу, а не «на ближайшем минутном тике».
        _scheduler.EvaluateNow(id, db);

        await WriteJson(ctx.Response, new { ok = true, id, _revision = _databaseEpoch + ":" + record["edit_version"] });
    }

    private async Task Delete(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; return; }

        var id = json.Value.TryGetProperty("id", out var eid) ? eid.GetString() ?? "" : "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }

        if (!await CheckRevision(ctx, json.Value, db, id)) return;

        using (DiagTrace.Span("kill")) _scheduler.Kill(id);
        db.Del(Table, where: $"\"id\" = '{id}'");
        await WriteJson(ctx.Response, new { ok = true });
    }

    private async Task ResetAttempts(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null || !json.Value.TryGetProperty("id", out var value))
            throw new ArgumentException("Task ID is required");
        var id = value.GetString() ?? "";
        ValidateId(id);
        var changed = db.Query($"UPDATE \"{Table}\" SET \"runs_total\" = '0', \"runs_success\" = '0' WHERE \"id\" = '{id}'", thrw: true);
        if (changed == "0") throw new KeyNotFoundException("Task not found");
        await WriteJson(ctx.Response, new { ok = true, id });
    }

    private async Task RunNow(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; return; }

        var id = json.Value.TryGetProperty("id", out var eid) ? eid.GetString() ?? "" : "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }

        // Необязательные args на этот залп: уходят в очередь вместо args задачи,
        // сохранённая задача не меняется. Проверка стоит до поиска задачи, чтобы
        // вызывающий мог узнать, понимает ли этот Cronopus поле, не запуская ничего.
        string? args = null;
        if (json.Value.TryGetProperty("args", out var eargs) && eargs.ValueKind != JsonValueKind.Null)
        {
            args = eargs.ValueKind == JsonValueKind.String ? eargs.GetString()?.Trim() : null;
            if (string.IsNullOrEmpty(args))
            {
                ctx.Response.StatusCode = 400;
                await WriteJson(ctx.Response, new { error = "args must be a non-empty string" });
                return;
            }
        }

        if (!TryReadCount(json.Value, out var count))
        {
            ctx.Response.StatusCode = 400;
            await WriteJson(ctx.Response,
                new { error = $"count must be an integer between 1 and {SchedulerService.MaxManualBurst}" });
            return;
        }

        // Получить запись и прогнать через LaunchAsync минуя триггер.
        // Колонки — через RowColumns: last_output читать нельзя, вывод шаблона
        // содержит разделитель колонок и сдвигает всю строку.
        var cols = SchedulerService.RowColumns(db);
        var rows = db.GetLines(string.Join(",", cols), Table, where: $"\"id\" = '{id}'");
        if (rows.Count == 0) { ctx.Response.StatusCode = 404; return; }

        var row = ParseRow(rows[0], cols);
        if (row.GetValueOrDefault("executor") == "bas" && !string.IsNullOrEmpty(args))
        {
            ctx.Response.StatusCode = 400;
            await WriteJson(ctx.Response, new { error = "Set BAS resources in Payload." });
            return;
        }
        var queued = _scheduler.EnqueueManual(id, row, db, count, args);
        await WriteJson(ctx.Response, new { ok = true, id, queued, args });
    }

    /// <summary>
    /// Сколько прогонов заказано. Поле необязательное: без него — один прогон.
    /// Число принимается и как JSON-число, и как строка — поле ввода в браузере
    /// отдаёт строку.
    /// </summary>
    private static bool TryReadCount(JsonElement json, out int count)
    {
        count = 1;
        if (!json.TryGetProperty("count", out var el)) return true;

        switch (el.ValueKind)
        {
            case JsonValueKind.Null or JsonValueKind.Undefined:
                return true;
            case JsonValueKind.Number when el.TryGetInt32(out var n):
                count = n;
                break;
            case JsonValueKind.String when int.TryParse(el.GetString(), out var s):
                count = s;
                break;
            default:
                return false;
        }

        return count >= 1 && count <= SchedulerService.MaxManualBurst;
    }

    private async Task Stop(TaskerExchange ctx)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; return; }

        var id = json.Value.TryGetProperty("id", out var eid) ? eid.GetString() ?? "" : "";
        _scheduler.Kill(id);
        await WriteJson(ctx.Response, new { ok = true });
        Console.BackgroundColor = ConsoleColor.Red;
        Console.WriteLine($"killed {id}");
        Console.ResetColor();
    }

    private async Task LiveOutput(TaskerExchange ctx)
    {
        var id    = ctx.Request.QueryString["id"]    ?? "";
        var runId = ctx.Request.QueryString["runId"] ?? "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }
        var output = _scheduler.GetLiveOutput(id, string.IsNullOrEmpty(runId) ? null : runId);
        var isLive = _scheduler.IsRunning(id);
        var result = _scheduler.GetResult(id);
        await WriteJson(ctx.Response, new { id, isLive, output, result });
    }

    private async Task ClearOutput(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; return; }
        var id = json.Value.TryGetProperty("id", out var eid) ? eid.GetString() ?? "" : "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }
        _scheduler.ClearLiveOutput(id);
        db.Query($"UPDATE \"{Table}\" SET \"last_output\" = '' WHERE \"id\" = '{id}'");
        await WriteJson(ctx.Response, new { ok = true });
    }

    private async Task Output(TaskerExchange ctx, Db db)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }

        var output   = db.Get("last_output", Table, where: $"\"id\" = '{id}'") ?? "";
        var status   = db.Get("status",      Table, where: $"\"id\" = '{id}'") ?? "";
        var lastExit = db.Get("last_exit",   Table, where: $"\"id\" = '{id}'") ?? "";
        var isLive   = _scheduler.IsRunning(id);
        var result   = _scheduler.GetResult(id);
        await WriteJson(ctx.Response, new { id, status, isLive, output, result });
    }

    private async Task GetPayload(TaskerExchange ctx, Db db)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }

        var schema = db.Get("payload_schema", Table, where: $"\"id\" = '{id}'") ?? "";
        var values = db.Get("payload_values", Table, where: $"\"id\" = '{id}'") ?? "";
        if (db.Get("executor", Table, where: $"id='{id}'") == "bas") values = BasTaskStorage.Read(values);
        await WriteJson(ctx.Response, new { id, schema, values });
    }

    private async Task SavePayload(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; return; }

        var id     = json.Value.TryGetProperty("id",     out var eid) ? eid.GetString() ?? "" : "";
        var schema = json.Value.TryGetProperty("schema", out var sch) ? sch.GetString() ?? "" : "";
        var values = json.Value.TryGetProperty("values", out var val) ? val.GetString() ?? "" : "";

        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }

        if (!await CheckRevision(ctx, json.Value, db, id)) return;

        if (db.Get("executor", Table, where: $"id='{id}'") == "bas")
        {
            if (!await ValidateBas(ctx, db.Get("script_path", Table, where: $"id='{id}'"), values)) return;
            values = BasTaskStorage.Protect(values);
            schema = "[]";
        }
        var nextVersion = Guid.NewGuid().ToString("N");
        var escapedId = id.Replace("'", "''");
        var escapedSchema = schema.Replace("'", "''");
        var escapedValues = values.Replace("'", "''");
        try
        {
            if (string.IsNullOrWhiteSpace(db.Get("id", Table, where: $"\"id\" = '{escapedId}'")))
            {
                ctx.Response.StatusCode = 404;
                await WriteJson(ctx.Response, new { ok = false, error = "Task not found. Save the task before editing its payload." });
                return;
            }
            db.Query($"UPDATE \"{Table}\" SET \"payload_schema\" = '{escapedSchema}', \"payload_values\" = '{escapedValues}', \"edit_version\" = '{nextVersion}' WHERE \"id\" = '{escapedId}'", thrw: true);
            var verified = db.Query($"SELECT COUNT(*) FROM \"{Table}\" WHERE \"id\" = '{escapedId}' AND \"payload_schema\" = '{escapedSchema}' AND \"payload_values\" = '{escapedValues}'", thrw: true);
            if (verified.Trim() != "1") throw new InvalidOperationException("Payload was not persisted.");
        }
        catch (Exception ex)
        {
            ctx.Response.StatusCode = 500;
            await WriteJson(ctx.Response, new { ok = false, error = ex.GetBaseException().Message });
            return;
        }
        await WriteJson(ctx.Response, new { ok = true, _revision = _databaseEpoch + ":" + nextVersion });
    }
    
    private static CancellationToken GetDisconnectToken(TaskerExchange ctx)
    {
        var cts = new CancellationTokenSource();
        _ = Task.Run(async () =>
        {
            while (!cts.Token.IsCancellationRequested)
            {
                await Task.Delay(5000);
                try
                {
                    await ctx.Response.OutputStream.WriteAsync(Array.Empty<byte>());
                    await ctx.Response.OutputStream.FlushAsync();
                }
                catch { cts.Cancel(); break; }
            }
        });
        return cts.Token;
    }

    private async Task Instances(TaskerExchange ctx)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }
        await WriteJson(ctx.Response, _scheduler.GetInstances(id));
    }

    private async Task Resources(TaskerExchange ctx)
        => await WriteJson(ctx.Response, _scheduler.GetResources());

    private async Task KillInstance(TaskerExchange ctx)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; return; }
        var id    = json.Value.TryGetProperty("id",    out var eid)    ? eid.GetString()    ?? "" : "";
        var runId = json.Value.TryGetProperty("runId", out var erunid) ? erunid.GetString() ?? "" : "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }
        if (string.IsNullOrEmpty(runId)) _scheduler.Kill(id);
        else                             _scheduler.KillInstance(id, runId);
        await WriteJson(ctx.Response, new { ok = true });
    }

    private async Task QueueItems(TaskerExchange ctx, Db db)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }
        await WriteJson(ctx.Response, _scheduler.GetQueueItems(db, id));
    }

    private async Task ClearQueue(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; return; }
        var id = json.Value.TryGetProperty("id", out var eid) ? eid.GetString() ?? "" : "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }
        _scheduler.ClearQueue(db, id);
        await WriteJson(ctx.Response, new { ok = true });
    }

    // ── Page ──────────────────────────────────────────────────────────────────

    private async Task ServePage(TaskerOutput response)
    {
        string filePath = Path.Combine(_wwwrootPath, "tasker.html");
        if (File.Exists(filePath))
        {
            var bytes = await File.ReadAllBytesAsync(filePath);
            response.ContentType = "text/html; charset=utf-8";
            response.ContentLength64 = bytes.Length;
            await response.OutputStream.WriteAsync(bytes);
        }
        else
        {
            response.StatusCode = 404;
            var bytes = Encoding.UTF8.GetBytes($"tasker.html not found at: {filePath}");
            await response.OutputStream.WriteAsync(bytes);
        }
        response.Close();
    }

    // ── Helpers ───────────────────────────────────────────────────────────────
    private async Task ProcessStats(TaskerExchange ctx)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }

        var (pid, uptimeSec, memoryMB, running) = _scheduler.GetProcessInfo(id);
        await WriteJson(ctx.Response, new { pid, uptimeSec, memoryMB, running });
    }
    
    private static async Task<JsonElement?> ReadJson(TaskerInput request)
    {
        using var reader = new StreamReader(request.InputStream);
        var body = await reader.ReadToEndAsync();
        try { return JsonSerializer.Deserialize<JsonElement>(body); }
        catch { return null; }
    }

    private static List<Dictionary<string, string>> RowsToList(List<string> rows, List<string> columns)
    {
        var result = new List<Dictionary<string, string>>();
        foreach (var row in rows)
        {
            if (string.IsNullOrWhiteSpace(row)) continue;
            var values = row.Split('¦');
            var dict   = new Dictionary<string, string>();
            for (int i = 0; i < columns.Count && i < values.Length; i++)
                dict[columns[i]] = values[i];
            result.Add(dict);
        }
        return result;
    }

    private static Dictionary<string, string> ParseRow(string row, List<string> columns)
    {
        var values = row.Split('¦');
        var dict   = new Dictionary<string, string>();
        for (int i = 0; i < columns.Count && i < values.Length; i++)
            dict[columns[i]] = values[i];
        return dict;
    }

    private async Task Build(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; await WriteJson(ctx.Response, new { error = "Invalid JSON" }); return; }

        if (!json.Value.TryGetProperty("id", out var idProp))
        { ctx.Response.StatusCode = 400; await WriteJson(ctx.Response, new { error = "id required" }); return; }

        var id         = idProp.GetString() ?? "";
        var scriptPath = db.Get("script_path", Table, where: $"\"id\" = '{id}'");
        var executor   = db.Get("executor",    Table, where: $"\"id\" = '{id}'");

        if (executor != "csx-internal")
        {
            await WriteJson(ctx.Response, new { ok = true, errors = Array.Empty<string>(), message = "not a csx task" });
            return;
        }

        var errors = await CsxExecutor.CompileAsync<CsxGlobals>(scriptPath);

        if (errors.Count == 0)
            await WriteJson(ctx.Response, new { ok = true, errors = Array.Empty<string>() });
        else
            await WriteJson(ctx.Response, new { ok = false, errors });
    }
    
    private async Task OpenFile(TaskerExchange ctx)
    {
        var filePath = ctx.Request.QueryString["path"] ?? "";
        if (string.IsNullOrWhiteSpace(filePath) || !File.Exists(filePath))
        {
            await WriteJson(ctx.Response, new { ok = false, error = "File not found: " + filePath });
            return;
        }

        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
        {
            FileName        = filePath,
            UseShellExecute = true
        });

        await WriteJson(ctx.Response, new { ok = true });
    }

    private async Task OpenFolder(TaskerExchange ctx)
    {
        var filePath = ctx.Request.QueryString["path"] ?? "";
        if (string.IsNullOrWhiteSpace(filePath))
        {
            await WriteJson(ctx.Response, new { ok = false, error = "Path is empty" });
            return;
        }

        var dir = File.Exists(filePath) ? Path.GetDirectoryName(filePath) : filePath;
        if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir))
        {
            await WriteJson(ctx.Response, new { ok = false, error = "Directory not found: " + dir });
            return;
        }

        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
        {
            FileName        = "explorer.exe",
            Arguments       = dir,
            UseShellExecute = true
        });

        await WriteJson(ctx.Response, new { ok = true });
    }

    // ── Scan folder ────────────────────────────────────────────────────────────

    private async Task ScanFolder(TaskerExchange ctx, Db db)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        if (string.IsNullOrEmpty(id))
        {
            ctx.Response.StatusCode = 400;
            return;
        }

        var row = db.Get("executor,script_path", Table, where: $"\"id\" = '{id}'");
        if (string.IsNullOrEmpty(row))
        {
            await WriteJson(ctx.Response, new { });
            return;
        }

        var parts = row.Split('¦');
        var executor = parts.Length > 0 ? parts[0] : "";
        var scriptPath = parts.Length > 1 ? parts[1] : "";
        var folder = Directory.Exists(scriptPath) ? scriptPath : Path.GetDirectoryName(scriptPath) ?? "";

        var result = new
        {
            has_config = false,
            config_path = "",
            has_requirements = false,
            req_path = "",
            has_package_json = false,
            package_json_path = ""
        };

        if (IsJs(executor))
        {
            var cfg = Path.Combine(folder, "config.json");
            var pkg = Path.Combine(folder, "package.json");
            result = new
            {
                has_config = File.Exists(cfg),
                config_path = cfg,
                has_requirements = false,
                req_path = "",
                has_package_json = File.Exists(pkg),
                package_json_path = pkg
            };
        }
        else if (IsPy(executor))
        {
            var cfg = Path.Combine(folder, "config.py");
            var req = Path.Combine(folder, "requirements.txt");
            result = new
            {
                has_config = File.Exists(cfg),
                config_path = cfg,
                has_requirements = File.Exists(req),
                req_path = req,
                has_package_json = false,
                package_json_path = ""
            };
        }

        await WriteJson(ctx.Response, result);
    }

    // ── Package scripts ────────────────────────────────────────────────────────

    private async Task PackageScripts(TaskerExchange ctx, Db db)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        if (string.IsNullOrEmpty(id))
        {
            ctx.Response.StatusCode = 400;
            return;
        }

        var row = db.Get("executor,script_path", Table, where: $"\"id\" = '{id}'");
        if (string.IsNullOrEmpty(row))
        {
            await WriteJson(ctx.Response, new { ok = false, scripts = new { } });
            return;
        }

        var parts = row.Split('¦');
        var executor = parts.Length > 0 ? parts[0] : "";
        var scriptPath = parts.Length > 1 ? parts[1] : "";

        if (!IsJs(executor))
        {
            await WriteJson(ctx.Response, new { ok = false, scripts = new { } });
            return;
        }

        var folder = Directory.Exists(scriptPath) ? scriptPath : Path.GetDirectoryName(scriptPath) ?? "";
        var pkgPath = Path.Combine(folder, "package.json");

        if (!File.Exists(pkgPath))
        {
            await WriteJson(ctx.Response, new { ok = true, scripts = new { }, missing = true });
            return;
        }

        try
        {
            var json = await File.ReadAllTextAsync(pkgPath);
            var pkg = JsonSerializer.Deserialize<JsonElement>(json);
            var scripts = pkg.TryGetProperty("scripts", out var s) ? s : new JsonElement();
            await WriteJson(ctx.Response, new { ok = true, scripts });
        }
        catch (Exception ex)
        {
            await WriteJson(ctx.Response, new { ok = false, scripts = new { }, error = ex.Message });
        }
    }

    // ── Config file ────────────────────────────────────────────────────────────

    private async Task GetConfigFile(TaskerExchange ctx, Db db)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        var type = ctx.Request.QueryString["type"] ?? "config";

        if (string.IsNullOrEmpty(id))
        {
            ctx.Response.StatusCode = 400;
            return;
        }

        var row = db.Get("executor,script_path", Table, where: $"\"id\" = '{id}'");
        if (string.IsNullOrEmpty(row))
        {
            await WriteJson(ctx.Response, new { ok = false, error = "Schedule not found" });
            return;
        }

        var parts = row.Split('¦');
        var executor = parts.Length > 0 ? parts[0] : "";
        var scriptPath = parts.Length > 1 ? parts[1] : "";

        string configPath;
        bool found;

        if (type == "package" && IsJs(executor))
        {
            var folder = Directory.Exists(scriptPath) ? scriptPath : Path.GetDirectoryName(scriptPath) ?? "";
            configPath = Path.Combine(folder, "package.json");
            found = File.Exists(configPath);
        }
        else
        {
            (configPath, found) = ResolveConfigPath(executor, scriptPath);
        }

        if (!found)
        {
            await WriteJson(ctx.Response, new { ok = true, missing = true, path = configPath, content = "" });
            return;
        }

        try
        {
            var content = await File.ReadAllTextAsync(configPath);
            await WriteJson(ctx.Response, new { ok = true, path = configPath, content });
        }
        catch (Exception ex)
        {
            await WriteJson(ctx.Response, new { ok = false, error = ex.Message });
        }
    }

    private async Task SaveConfigFile(TaskerExchange ctx)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null)
        {
            ctx.Response.StatusCode = 400;
            return;
        }

        var path = json.Value.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var content = json.Value.TryGetProperty("content", out var c) ? c.GetString() ?? "" : "";

        if (string.IsNullOrEmpty(path))
        {
            ctx.Response.StatusCode = 400;
            return;
        }

        try
        {
            await File.WriteAllTextAsync(path, content);
            await WriteJson(ctx.Response, new { ok = true });
        }
        catch (Exception ex)
        {
            await WriteJson(ctx.Response, new { ok = false, error = ex.Message });
        }
    }

    // ── venv ───────────────────────────────────────────────────────────────────

    /// <summary>
    /// Создаёт venv рядом со скриптом, если его ещё нет. Вызывается по галке
    /// Use venv, чтобы каталог появился до первого запуска, а не во время него.
    /// </summary>
    private async Task EnsureVenv(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        var id   = json?.TryGetProperty("id", out var eid) == true ? eid.GetString() ?? "" : "";
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }

        var scriptPath = db.Get("script_path", Table, where: $"\"id\" = '{id}'");
        if (string.IsNullOrWhiteSpace(scriptPath))
        {
            await WriteJson(ctx.Response, new { ok = false, error = "Schedule not found" });
            return;
        }

        var lines = new List<string>();
        var interpreter = await Task.Run(() => PythonEnv.Ensure(scriptPath, lines.Add));
        var created = File.Exists(interpreter);

        await WriteJson(ctx.Response, new { ok = created, interpreter, log = lines });
    }

    // ── Параметры скрипта ──────────────────────────────────────────────────────

    /// <summary>
    /// Параметры командной строки python-скрипта по ?id= задачи или по ?path=
    /// (для ещё не сохранённой задачи, тогда venv берётся из ?venv=true).
    /// Скрипт только разбирается, не запускается.
    /// </summary>
    private async Task GetScriptParams(TaskerExchange ctx, Db db)
    {
        var id         = ctx.Request.QueryString["id"] ?? "";
        var scriptPath = ctx.Request.QueryString["path"] ?? "";
        var executor   = ctx.Request.QueryString["executor"] ?? "python";
        var useVenv    = ctx.Request.QueryString["venv"] == "true";

        if (!string.IsNullOrEmpty(id))
        {
            var row = db.Get("executor,script_path,use_venv", Table, where: $"\"id\" = '{id.Replace("'", "''")}'");
            if (string.IsNullOrEmpty(row))
            {
                await WriteJson(ctx.Response, new { ok = false, step = "task", error = $"schedule not found: {id}" });
                return;
            }
            var parts  = row.Split('¦');
            executor   = parts.Length > 0 ? parts[0] : "";
            scriptPath = parts.Length > 1 ? parts[1] : "";
            useVenv    = parts.Length > 2 && parts[2] == "true";
        }

        if (string.IsNullOrWhiteSpace(scriptPath)) { ctx.Response.StatusCode = 400; return; }

        if (executor == "bas")
        {
            try
            {
                var resources = BasXmlProject.Resources(scriptPath);
                await WriteJson(ctx.Response, new { ok = true, bas = JsonSerializer.SerializeToElement(resources, JsonSerializerOptions.Web) });
            }
            catch (Exception ex) when (ex is ArgumentException or IOException or System.Xml.XmlException or UnauthorizedAccessException)
            {
                ctx.Response.StatusCode = 400;
                await WriteJson(ctx.Response, new { ok = false, error = ex.Message });
            }
            return;
        }
        if (executor != "python")
        {
            await WriteJson(ctx.Response, new { ok = false, step = "executor", error = $"executor is {executor}, not python" });
            return;
        }

        var result = await ScriptParams.InspectAsync(scriptPath, useVenv);
        await WriteJson(ctx.Response, result);
    }

    /// <summary>
    /// Команда, которой Tasker запустит задачу с этим payload: для строки превью
    /// в модалке и Execution. Без schema/values используется сохранённый payload;
    /// экзекутор, путь и Args всегда берутся из задачи. Пароли замаскированы.
    /// </summary>
    private async Task ArgsPreview(TaskerExchange ctx, Db db)
    {
        var json = await ReadJson(ctx.Request);
        string Prop(string key) => json?.TryGetProperty(key, out var v) == true && v.ValueKind == JsonValueKind.String
            ? v.GetString() ?? "" : "";

        var id = Prop("id");
        if (string.IsNullOrEmpty(id)) { ctx.Response.StatusCode = 400; return; }

        var row = db.Get("executor,script_path,args,use_venv", Table, where: $"\"id\" = '{id.Replace("'", "''")}'");
        if (string.IsNullOrEmpty(row))
        {
            await WriteJson(ctx.Response, new { ok = false, step = "task", error = $"schedule not found: {id}" });
            return;
        }
        var parts      = row.Split('¦');
        var executor   = parts.Length > 0 ? parts[0] : "";
        var scriptPath = parts.Length > 1 ? parts[1] : "";
        var args       = parts.Length > 2 ? parts[2] : "";
        var useVenv    = parts.Length > 3 && parts[3] == "true";

        if (executor == "bas")
        {
            await WriteJson(ctx.Response, new { ok = true, command = "FastExecuteScript.exe --silent", skipped = Array.Empty<string>() });
            return;
        }
        if (executor == "xml")
        {
            await WriteJson(ctx.Response, new { ok = true, command = "", note = "xml: payload goes to project variables" });
            return;
        }

        try
        {
            var schema = json?.TryGetProperty("schema", out _) == true ? Prop("schema")
                : db.Get("payload_schema", Table, where: $"\"id\" = '{id.Replace("'", "''")}'") ?? "";
            var values = json?.TryGetProperty("values", out _) == true ? Prop("values")
                : db.Get("payload_values", Table, where: $"\"id\" = '{id.Replace("'", "''")}'") ?? "";
            var result = PayloadArgs.Build(executor, args, schema, values);
            var (fileName, arguments) = SchedulerService.BuildCommand(executor, scriptPath, result.Masked, useVenv);
            await WriteJson(ctx.Response, new { ok = true, command = $"{PayloadArgs.Quote(fileName)} {arguments}".TrimEnd(), skipped = result.Skipped });
        }
        catch (Exception ex) when (ex is JsonException or ArgumentException)
        {
            await WriteJson(ctx.Response, new { ok = false, step = "payload", error = $"{ex.GetType().Name}: {ex.Message}" });
        }
    }

    // ── Установка зависимостей ─────────────────────────────────────────────────

    /// <summary>
    /// npm install / pip install с потоковым выводом. Для python установка идёт
    /// интерпретатором venv, если галка Use venv включена, иначе системным.
    /// </summary>
    private async Task InstallStream(TaskerExchange ctx, Db db)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        var row = db.Get("executor,script_path,use_venv", Table, where: $"\"id\" = '{id}'");

        ctx.Response.ContentType = "text/event-stream";
        ctx.Response.Headers.Add("Cache-Control", "no-cache");
        ctx.Response.Headers.Add("X-Accel-Buffering", "no");
        ctx.Response.StatusCode = 200;
        var output = ctx.Response.OutputStream;

        if (string.IsNullOrWhiteSpace(row))
        {
            await SendInstallLine(output, "[ERR] schedule not found", "ERROR");
            await FinishInstall(ctx, output);
            return;
        }

        var parts      = row.Split('¦');
        var executor   = parts.Length > 0 ? parts[0] : "";
        var scriptPath = parts.Length > 1 ? parts[1] : "";
        var useVenv    = parts.Length > 2 && parts[2] == "true";
        var folder     = PythonEnv.FolderOf(scriptPath);

        if (!Directory.Exists(folder))
        {
            await SendInstallLine(output, $"[ERR] folder not found: {folder}", "ERROR");
            await FinishInstall(ctx, output);
            return;
        }

        string fileName, arguments;
        if (IsJs(executor))
        {
            fileName  = OperatingSystem.IsWindows() ? "cmd.exe" : "npm";
            arguments = OperatingSystem.IsWindows() ? "/c npm install" : "install";
        }
        else
        {
            var requirements = Path.Combine(folder, "requirements.txt");
            if (!File.Exists(requirements))
            {
                await SendInstallLine(output, "[ERR] requirements.txt not found", "ERROR");
                await FinishInstall(ctx, output);
                return;
            }
            var lines = new List<string>();
            fileName = useVenv ? PythonEnv.Ensure(scriptPath, lines.Add) : "python";
            foreach (var line in lines) await SendInstallLine(output, line, "INFO");
            arguments = "-m pip install -r requirements.txt";
        }

        await RunInstallProcess(output, fileName, arguments, folder,ctx.Cancellation);
        await FinishInstall(ctx, output);
    }

    private static async Task RunInstallProcess(Stream output, string fileName, string arguments, string cwd,CancellationToken cancellation)
    {
        var psi = new System.Diagnostics.ProcessStartInfo
        {
            FileName               = fileName,
            Arguments              = arguments,
            WorkingDirectory       = cwd,
            RedirectStandardOutput = true,
            RedirectStandardError  = true,
            UseShellExecute        = false,
            CreateNoWindow         = true,
        };

        try
        {
            using var proc = System.Diagnostics.Process.Start(psi);
            if (proc == null)
            {
                await SendInstallLine(output, $"[ERR] cannot start {fileName}", "ERROR");
                return;
            }

            using var cancel=cancellation.Register(()=>{try{proc.Kill(true);}catch{}});
            using var writeGate=new SemaphoreSlim(1,1);
            async Task Drain(StreamReader reader,string level){
                var buffer=new char[2048];int count;
                while((count=await reader.ReadAsync(buffer.AsMemory(),cancellation))>0){
                    await writeGate.WaitAsync(cancellation);
                    try{await SendInstallLine(output,new string(buffer,0,count),level);}finally{writeGate.Release();}
                }
            }
            await Task.WhenAll(Drain(proc.StandardOutput,"INFO"),Drain(proc.StandardError,"ERROR"));
            await proc.WaitForExitAsync(cancellation);
            await SendInstallLine(output, $"exit code {proc.ExitCode}", proc.ExitCode == 0 ? "INFO" : "ERROR");
        }
        catch (Exception ex)
        {
            await SendInstallLine(output, "[ERR] " + ex.Message, "ERROR");
        }
    }

    private static async Task SendInstallLine(Stream output, string line, string level)
    {
        var payload = System.Text.Json.JsonSerializer.Serialize(new { line, level });
        var bytes   = System.Text.Encoding.UTF8.GetBytes($"event: output\ndata: {payload}\n\n");
        await output.WriteAsync(bytes);
        await output.FlushAsync();
    }

    private static async Task FinishInstall(TaskerExchange ctx, Stream output)
    {
        var bytes = System.Text.Encoding.UTF8.GetBytes("event: done\ndata: {}\n\n");
        await output.WriteAsync(bytes);
        await output.FlushAsync();
        ctx.Response.Close();
    }

    // ── Предпросмотр расписания ────────────────────────────────────────────────

    /// <summary>
    /// Ближайшие расчётные запуски по несохранённым настройкам формы —
    /// упрощённый отладчик расписания. Ошибки настроек возвращаются списком,
    /// по ним форма подсвечивает поля и блокирует включение.
    /// </summary>
    private static async Task SchedulePreview(TaskerExchange ctx)
    {
        var json = await ReadJson(ctx.Request);
        if (json == null) { ctx.Response.StatusCode = 400; return; }

        var mode = json.Value.TryGetProperty("mode", out var m) ? m.GetString() ?? "off" : "off";
        var now  = DateTime.UtcNow;

        if (mode == "cron")
        {
            var cron = json.Value.TryGetProperty("cron", out var c) ? c.GetString() ?? "" : "";
            try
            {
                var expr  = Cronos.CronExpression.Parse(cron);
                var times = new List<string>();
                var cursor = now;
                for (var i = 0; i < 20; i++)
                {
                    var next = expr.GetNextOccurrence(cursor, TimeZoneInfo.Utc);
                    if (!next.HasValue) break;
                    times.Add(next.Value.ToString("yyyy-MM-dd HH:mm"));
                    cursor = next.Value;
                }
                await WriteJson(ctx.Response, new { ok = true, errors = Array.Empty<string>(), times });
            }
            catch (Exception ex)
            {
                await WriteJson(ctx.Response, new { ok = false, errors = new[] { ex.Message }, times = Array.Empty<string>() });
            }
            return;
        }

        var raw  = json.Value.TryGetProperty("schedule_json", out var sj) ? sj.GetString() ?? "" : "";
        var spec = ZpSchedule.Parse(raw);
        if (!spec.IsValid)
        {
            await WriteJson(ctx.Response, new { ok = false, errors = spec.Errors, times = Array.Empty<string>() });
            return;
        }

        var format = spec.UsesFractionalPause ? "yyyy-MM-dd HH:mm:ss.FFF" : "yyyy-MM-dd HH:mm";
        var preview = ZpSchedule.Preview(spec, now)
                                .Select(t => t.ToString(format))
                                .ToList();
        await WriteJson(ctx.Response, new { ok = true, errors = Array.Empty<string>(), times = preview });
    }

    // ── Open terminal ──────────────────────────────────────────────────────────

    private async Task OpenTerminal(TaskerExchange ctx, Db db)
    {
        var id = ctx.Request.QueryString["id"] ?? "";
        if (string.IsNullOrEmpty(id))
        {
            ctx.Response.StatusCode = 400;
            return;
        }

        var scriptPath = db.Get("script_path", Table, where: $"\"id\" = '{id}'");
        if (string.IsNullOrEmpty(scriptPath))
        {
            await WriteJson(ctx.Response, new { ok = false, error = "Schedule not found" });
            return;
        }

        var folder = Directory.Exists(scriptPath) ? scriptPath : Path.GetDirectoryName(scriptPath) ?? "";

        if (string.IsNullOrEmpty(folder) || !Directory.Exists(folder))
        {
            await WriteJson(ctx.Response, new { ok = false, error = $"Folder not found: {folder}" });
            return;
        }

        try
        {
            var error = LaunchTerminal(folder);
            if (error != null)
            {
                await WriteJson(ctx.Response, new { ok = false, error });
            }
            else
            {
                await WriteJson(ctx.Response, new { ok = true });
            }
        }
        catch (Exception ex)
        {
            await WriteJson(ctx.Response, new { ok = false, error = ex.Message });
        }
    }

    // ── Helper methods ─────────────────────────────────────────────────────────

    private static bool IsJs(string executor) => executor is "node" or "ts-node" or "npm";
    private static bool IsPy(string executor) => executor == "python";

    private static (string path, bool found) ResolveConfigPath(string executor, string scriptPath)
    {
        if (IsJs(executor))
        {
            var folder = Directory.Exists(scriptPath) ? scriptPath : Path.GetDirectoryName(scriptPath) ?? "";
            var cfg = Path.Combine(folder, "config.json");
            return (cfg, File.Exists(cfg));
        }
        else if (IsPy(executor))
        {
            var folder = Path.GetDirectoryName(scriptPath) ?? "";
            var cfg = Path.Combine(folder, "config.py");
            return (cfg, File.Exists(cfg));
        }
        return ("", false);
    }

    /// <summary>
    /// Открыть терминал в папке задачи. Настройки нет: на Windows это
    /// PowerShell, на Linux — первый найденный системный эмулятор терминала.
    /// </summary>
    private static string? LaunchTerminal(string cwd)
    {
        if (OperatingSystem.IsWindows())
        {
            System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
            {
                FileName        = "powershell.exe",
                Arguments       = $"-NoExit -Command \"Set-Location '{cwd}'\"",
                UseShellExecute = true,
                CreateNoWindow  = false,
            });
            return null;
        }

        string[] candidates =
        [
            Environment.GetEnvironmentVariable("TERMINAL") ?? "",
            "x-terminal-emulator", "gnome-terminal", "konsole", "xfce4-terminal", "xterm",
        ];

        foreach (var term in candidates.Where(t => !string.IsNullOrWhiteSpace(t)))
        {
            try
            {
                System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo
                {
                    FileName         = term,
                    WorkingDirectory = cwd,
                    UseShellExecute  = true,
                });
                return null;
            }
            catch { /* следующий кандидат */ }
        }

        return "No terminal emulator found. Set $TERMINAL.";
    }

    /// <summary>
    /// Системный диалог выбора пути. Из страницы полный путь получить нельзя:
    /// браузер отдаёт только имя файла, а планировщику нужен абсолютный путь.
    /// Поэтому диалог открывает само приложение.
    ///
    /// Параметры: mode=file|folder, ext — подсказка для фильтра, start — откуда
    /// начать. Отмена — не ошибка, возвращается пустой путь.
    /// </summary>
    private static async Task Pick(TaskerExchange ctx)
    {
        var mode  = ctx.Request.QueryString["mode"]  ?? "file";
        var ext   = ctx.Request.QueryString["ext"]   ?? "";
        var start = ctx.Request.QueryString["start"] ?? "";

        string picked;
        try
        {
            picked = ShowPicker(mode, ext, start);
        }
        catch (Exception ex)
        {
            await WriteJson(ctx.Response, new { ok = false, error = ex.Message });
            return;
        }

        await WriteJson(ctx.Response, new { ok = true, path = picked });
    }

#if WINDOWS
    /// <summary>
    /// Диалоги WinForms требуют STA, а запрос обрабатывается в потоке пула,
    /// поэтому окно поднимается на отдельном потоке и мы ждём его закрытия.
    /// Владелец — скрытая форма поверх остальных: иначе диалог уходит за окно
    /// приложения и выглядит как зависание.
    /// </summary>
    internal static string ShowPicker(string mode, string ext, string start)
    {
        var result = "";
        var thread = new Thread(() =>
        {
            using var owner = new System.Windows.Forms.Form
            {
                TopMost       = true,
                ShowInTaskbar = false,
                Size          = new System.Drawing.Size(0, 0),
                StartPosition = System.Windows.Forms.FormStartPosition.CenterScreen,
            };
            owner.Show();
            owner.Hide();

            if (mode == "folder")
            {
                using var dialog = new System.Windows.Forms.FolderBrowserDialog();
                if (Directory.Exists(start)) dialog.SelectedPath = start;
                if (dialog.ShowDialog(owner) == System.Windows.Forms.DialogResult.OK)
                    result = dialog.SelectedPath;
            }
            else
            {
                using var dialog = new System.Windows.Forms.OpenFileDialog
                {
                    CheckFileExists = true,
                    Filter          = FilterFor(ext),
                };
                var dir = Directory.Exists(start) ? start
                        : File.Exists(start)      ? Path.GetDirectoryName(start)
                        : null;
                if (!string.IsNullOrEmpty(dir)) dialog.InitialDirectory = dir;

                if (dialog.ShowDialog(owner) == System.Windows.Forms.DialogResult.OK)
                    result = dialog.FileName;
            }
        });

        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
        return result;
    }

    /// <summary>Фильтр по типу задачи — чтобы не искать .xml среди всего подряд.</summary>
    private static string FilterFor(string ext) => ext switch
    {
        "bas"     => "BrowserAutomationStudio XML (*.xml)|*.xml",
        "xml"     => "Шаблон ZennoPoster (*.xml)|*.xml|Все файлы (*.*)|*.*",
        "csx"     => "Скрипт C# (*.csx)|*.csx|Все файлы (*.*)|*.*",
        "py"      => "Python (*.py)|*.py|Все файлы (*.*)|*.*",
        "js"      => "JavaScript (*.js;*.ts)|*.js;*.ts|Все файлы (*.*)|*.*",
        "ps1"     => "PowerShell (*.ps1)|*.ps1|Все файлы (*.*)|*.*",
        "exe"     => "Программа (*.exe)|*.exe|Все файлы (*.*)|*.*",
        "dll"     => "Библиотека .NET (*.dll)|*.dll",
        "cmd"     => "Пакетный файл (*.cmd;*.bat)|*.cmd;*.bat|Все файлы (*.*)|*.*",
        "sh"      => "Shell (*.sh)|*.sh|Все файлы (*.*)|*.*",
        _         => "Все файлы (*.*)|*.*",
    };
#else
    internal static string ShowPicker(string mode, string ext, string start)
        => throw new PlatformNotSupportedException(
            "Выбор пути через системный диалог доступен только в сборке под Windows.");
#endif

}
