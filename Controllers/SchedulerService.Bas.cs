using System.Text.Json;

namespace Cronopus;

public sealed partial class SchedulerService
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, SemaphoreSlim> _basGates = new();
    private string? _basRoot;
    private Task _basRecovery = Task.CompletedTask;

    public void ConfigureBas(BridgeStore store, BasControlService service)
    {
        _basRoot = Path.Combine(store.Root, "bas");
        _basRecovery = service.Recovery;
        void Import(Db db)
        {
            try
            {
                PrepareTables(db);
                BasTaskStorage.Import(db, store);
            }
            catch (Exception error) { _log?.Error($"BAS import failed: {error.Message}"); }
        }
        _dbService.Connected += Import;
        if (_dbService.TryGetDb(out var current) && current != null) Import(current);
    }

    private sealed record BasBatch(int Count, string[] Queue, bool Continuous)
    {
        public void SetQueueStatus(Db db, string status, string run = "")
        {
            if (Queue.Length == 0) return;
            var ids = string.Join(",", Queue.Select(id => $"'{SqlValue(id)}'"));
            db.Query($"UPDATE {QueueTable} SET status = '{status}', run_id = '{run}' WHERE uuid IN ({ids}) AND status IN ('pending','running')");
        }
    }

    private async Task LaunchBas(Db db, string id, string name, string path, string values,
        DateTime started, string runId, BasBatch batch, Dictionary<string, string> record, IDisposable? slot, int seconds, Action<string> broadcast)
    {
        var key = id + ":" + runId;
        using var cancel = new CancellationTokenSource();
        var instance = new RunningProcess(null, started, cancel, broadcast);
        _running[key] = instance;
        slot?.Dispose();
        using var timeout = new RunTimeout(seconds, cancel.Cancel);
        // Interrupt and kill_restart can remove the previous instance before its workspace is released.
        var gate = _basGates.GetOrAdd(id, _ => new SemaphoreSlim(1, 1));
        var acquired = false;
        var exit = "-1";
        BasProject? project = null;
        var threads = int.TryParse(record.GetValueOrDefault("max_threads"), out var n) ? Math.Clamp(n, 1, 256) : 1;
        var completed = 0;
        var succeeded = 0;
        var nextCheck = DateTime.MinValue;
        bool Continue()
        {
            var now = DateTime.UtcNow;
            if (!batch.Continuous || completed == batch.Count || now < nextCheck) return true;
            nextCheck = now.AddSeconds(1);
            using var control = DiagTrace.Gate(_controlGate, "controlGate");
            var current = ReadScheduleRow(db, id);
            if (current?.GetValueOrDefault("enabled") != "true" || IsHeld(current, now)
                || ReadZpSpec(current) is not { RepeatMode: "back_to_back" } spec) return false;
            return ZpSchedule.ShouldFire(spec, ReadState(current, 0, 1), now).Fire;
        }
        void Result(bool success)
        {
            if (completed >= batch.Count) return;
            using var control = DiagTrace.Gate(_controlGate, "controlGate");
            UpdateStatus(db, id, "running", DateTime.UtcNow, success ? "0" : "1", "", runId);
            if (completed < batch.Queue.Length)
                FinishQueueEntry(db, batch.Queue[completed], success ? "done" : "error", runId);
            if (batch.Continuous) NoteScheduledFire(db, id, record, 1);
            completed++;
            if (success) succeeded++;
        }
        try
        {
            UpdateStatus(db, id, "running", started, "", "", runId);
            if (_basRoot == null) throw new InvalidOperationException("BAS storage is unavailable");
            await _basRecovery.WaitAsync(cancel.Token);
            await gate.WaitAsync(cancel.Token);
            acquired = true;
            var workspace = Guid.TryParse(id, out var guid) ? guid.ToString("N")
                : Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(id)))[..32];
            var parameters = BasTaskStorage.Read(values);
            using var json = JsonDocument.Parse(parameters);
            project = new BasProject(id, "", name, path, parameters, threads);
            await using var engine = new BasControlClient(Path.Combine(_basRoot, workspace)) {
                Series = new BasSeriesLimits(threads, batch.Count),
                ContinueSeries = Continue
            };
            engine.AttemptFinished += Result;
            engine.ProcessStarted += pid => instance.NativePid = pid;
            engine.Message += (type, message) =>
                instance.AddLine($"[bas/{type}] " + BasControlService.Redact(project, message.GetProperty("text").GetString() ?? ""));
            using var preparation = CancellationTokenSource.CreateLinkedTokenSource(cancel.Token);
            preparation.CancelAfter(TimeSpan.FromMinutes(15));
            await engine.StartAsync(project, preparation.Token);
            var report = await engine.RunAsync(json.RootElement, 1, cancel.Token);
            var successes = report.GetProperty("successes").GetInt32();
            var failures = report.GetProperty("failures").GetInt32();
            if (successes < succeeded || failures < completed - succeeded || successes + failures > batch.Count)
                throw new BasFunctionException("BAS report disagrees with recorded attempts.");
            while (succeeded < successes) Result(true);
            while (completed < successes + failures) Result(false);
            if (completed != batch.Count)
                throw new BasFunctionException($"BAS stopped after {completed} of {batch.Count} executions.");
            cancel.Token.ThrowIfCancellationRequested();
            exit = failures == 0 ? "0" : "1";
        }
        catch (OperationCanceledException)
        {
            if (!cancel.IsCancellationRequested && instance.NativePid > 0) exit = "";
            instance.AddLine(timeout.Fired ? "[ERR] BAS execution timed out" :
                cancel.IsCancellationRequested ? "[bas] Stopped" : instance.NativePid > 0 ? "[bas] Schedule stopped" : "[ERR] BAS preparation timed out");
        }
        catch (Exception error)
        {
            instance.AddLine("[ERR] " + (project == null ? error.Message : BasControlService.Redact(project, error.Message)));
        }
        finally
        {
            if (acquired) gate.Release();
            SseHub.BroadcastOutput(JsonSerializer.Serialize(new { done = true, run = runId }), id);
            using (DiagTrace.Gate(_controlGate, "controlGate"))
            {
                batch.SetQueueStatus(db, "error", runId);
                _running.TryRemove(key, out _);
                var status = CountActiveInstances(id) > 0 ? "running" : exit is "0" or "" ? "idle" : "error";
                UpdateStatus(db, id, status, DateTime.UtcNow, exit, instance.Snapshot(), runId, countRun: false);
            }
            if (batch.Continuous && exit is "-1" or "") DrainQueueFor(db, id);
            else TopUp(db, id);
        }
    }
}
