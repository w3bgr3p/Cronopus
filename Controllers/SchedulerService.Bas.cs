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

    private async Task LaunchBas(Db db, string id, string name, string path, string values,
        DateTime started, string runId, string? queueUuid, IDisposable? slot, int seconds, Action<string> broadcast)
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
            project = new BasProject(id, "", name, path, parameters, 1);
            await using var engine = new BasControlClient(Path.Combine(_basRoot, workspace));
            engine.ProcessStarted += pid => instance.NativePid = pid;
            engine.Message += (type, message) =>
                instance.AddLine($"[bas/{type}] " + BasControlService.Redact(project, message.GetProperty("text").GetString() ?? ""));
            using var preparation = CancellationTokenSource.CreateLinkedTokenSource(cancel.Token);
            preparation.CancelAfter(TimeSpan.FromMinutes(15));
            await engine.StartAsync(project, preparation.Token);
            await engine.RunAsync(json.RootElement, 1, cancel.Token);
            cancel.Token.ThrowIfCancellationRequested();
            exit = "0";
        }
        catch (OperationCanceledException)
        {
            instance.AddLine(timeout.Fired ? "[ERR] BAS execution timed out" :
                cancel.IsCancellationRequested ? "[bas] Stopped" : "[ERR] BAS preparation timed out");
        }
        catch (Exception error)
        {
            instance.AddLine("[ERR] " + (project == null ? error.Message : BasControlService.Redact(project, error.Message)));
        }
        finally
        {
            if (acquired) gate.Release();
            SseHub.BroadcastOutput(JsonSerializer.Serialize(new { done = true, run = runId }), id);
            CompleteInstance(db, id, key, exit == "0" ? "idle" : "error", exit, instance.Snapshot(), runId);
            FinishQueueEntry(db, queueUuid, exit == "0" ? "done" : "error", runId);
            TopUp(db, id);
        }
    }
}
