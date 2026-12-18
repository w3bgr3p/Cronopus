using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Cronopus;

// Runs saved local BAS XML with the standard unprotected engine. No publication or Premium API.
public sealed partial class BasControlClient(string root, string? preparedEngine = null) : IBasControlEngine
{
    private string? _executable;
    private BasProject? _project;
    private string? _engineVersion;
    private readonly CancellationTokenSource _lifetime = new();
    public event Action<string, JsonElement>? Message;
    internal event Action<int>? ProcessStarted;
    internal BasSeriesLimits? Series { get; init; }
    internal event Action<bool>? AttemptFinished;
    internal Func<bool>? ContinueSeries { get; init; }
    private void Log(string type, string text) => Message?.Invoke(type, JsonSerializer.SerializeToElement(new { text }));
    public async Task StartAsync(BasProject project, CancellationToken ct)
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("BAS requires Windows");
        var prepared = BasXmlProject.Prepare(project.ProjectPath, project.Parameters);
        if (preparedEngine != null) _executable = preparedEngine;
        else
        {
            var shared = Path.Combine(Path.GetDirectoryName(root)!, "_engines");
            var engine = await new BasEnginePackage(shared).PrepareAsync(prepared.EngineVersion, text => Log("engine", text), ct);
            _executable = engine;
        }
        _project = project;
        _engineVersion = prepared.EngineVersion;
        Log("engine", "Local XML engine ready: " + prepared.EngineVersion);
    }
    public async Task<JsonElement> RunAsync(JsonElement parameters, int threadId, CancellationToken ct)
    {
        var project = _project ?? throw new IOException("BAS engine is not prepared");
        var executable = _executable!;
        var prepared = BasXmlProject.Prepare(project.ProjectPath, parameters.GetRawText());
        if (prepared.EngineVersion != _engineVersion) throw new BasConflictException("XML engine version changed. Release runtime before running this version.");
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, _lifetime.Token);
        ct = linked.Token;
        ct.ThrowIfCancellationRequested();
        if (preparedEngine != null) return await ExecuteAsync(project, prepared, executable, ct);

        using var lease = BasEngineWorkspace.Lock(root);
        BasEngineWorkspace.Clear(root);
        try
        {
            Log("engine", "Preparing isolated runtime (shared engine binaries)");
            executable = BasEngineFiles.Prepare(Path.GetDirectoryName(executable)!,
                Path.Combine(root, "engine", prepared.EngineVersion), ct);
            return await ExecuteAsync(project, prepared, executable, ct);
        }
        finally
        {
            // Closing a Windows job can leave worker DLLs mapped briefly.
            for (var attempt = 0; ; attempt++)
            {
                try { BasEngineWorkspace.Clear(root); break; }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    if (attempt == 9) { Log("engine", "BAS engine cleanup failed: " + ex.Message); break; }
                    await Task.Delay(100);
                }
            }
        }
    }

    private async Task<JsonElement> ExecuteAsync(BasProject project, BasPreparedProject prepared, string executable, CancellationToken ct)
    {
        var directory = Path.GetDirectoryName(executable)!;
        // Keep source XML and its resources untouched; only the owned engine receives a copy.
        BasRunStorage.Prune(Path.Combine(root, "runs"));
        var logs = Path.Combine(root, "runs", Guid.NewGuid().ToString("N")); Directory.CreateDirectory(logs);
        BasProjectContext.Apply(prepared.Document, project.ProjectPath, Series);
        if (Series != null) Log("engine", $"Tasker: {Series.Threads} thread(s), {(Series.Count == int.MaxValue ? "continuous" : Series.Count + " executions")}");
        prepared.Document.Save(Path.Combine(directory, "project.xml"));
        // Fresh defaults prevent a previous Actual.xml from overriding this launch's inputs.
        foreach (var name in new[] { "Actual.xml", "Actual.xml.default.xml" })
            if (File.Exists(Path.Combine(directory, name))) File.Delete(Path.Combine(directory, name));
        await File.WriteAllTextAsync(Path.Combine(directory, "settings.ini"),
            "[General]\nDefaultLanguageScript=en\nDefaultLanguageInterface=en\nLogLocation=" + logs.Replace('\\', '/') + "\n", new UTF8Encoding(false), ct);
        using var ownership = new TaskProcessLifetime();
        using var process = new Process { StartInfo = new ProcessStartInfo(executable)
        { WorkingDirectory = directory, UseShellExecute = false, CreateNoWindow = true } };
        process.StartInfo.ArgumentList.Add("--silent");
        ownership.Start(process);
        ProcessStarted?.Invoke(process.Id);
        Log("process", "BAS PID " + process.Id + " started · " + project.ProjectPath);
        var offsets = new Dictionary<string, long>(); var nextBudgetCheck = DateTime.UtcNow;
        try
        {
            while (!process.HasExited)
            {
                ct.ThrowIfCancellationRequested(); ReadLogs(logs, offsets);
                if (DateTime.UtcNow >= nextBudgetCheck) { BasRunStorage.CheckActive(logs); nextBudgetCheck = DateTime.UtcNow.AddSeconds(5); }
                if (ContinueSeries?.Invoke() == false) throw new OperationCanceledException(ct);
                await Task.Delay(250, ct);
            }
            await process.WaitForExitAsync(ct); BasRunStorage.CheckActive(logs); ReadLogs(logs, offsets);
            var report = Directory.Exists(Path.Combine(logs, "bas_reports"))
                ? Directory.EnumerateFiles(Path.Combine(logs, "bas_reports"), "*.txt").OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault() : null;
            if (report == null) throw new BasFunctionException("BAS exited with code " + process.ExitCode + " without an execution report. XML execution is unconfirmed.");
            if (new FileInfo(report).Length > 262144) throw new BasFunctionException("BAS execution report exceeds 256 KiB; inspect its native output files.");
            var text = await File.ReadAllTextAsync(report, ct);
            if (Series != null) text = Series.NormalizeReport(text);
            Log("report", text);
            var successes = Number(text, "Success"); var failures = Number(text, "Fails");
            if (process.ExitCode != 0 || (Series == null && failures > 0) || !Regex.IsMatch(text, Series == null ? @"Final Message\s*:\s*Success" : @"Final Message\s*:\s*(Success|Too Much Fails)"))
                throw new BasFunctionException("BAS execution failed. " + text);
            return JsonSerializer.SerializeToElement(new { processId = process.Id, exitCode = process.ExitCode, successes, failures, report = text, logsDirectory = logs });
        }
        finally
        {
            ownership.Dispose();
            if (!process.HasExited) { try { await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); } catch (TimeoutException) { } }
        }
    }
    private static int Number(string text, string key)
    { var match = Regex.Match(text, Regex.Escape(key) + @"\((\d+)\)"); return match.Success ? int.Parse(match.Groups[1].Value) : 0; }
    public ValueTask DisposeAsync() { _lifetime.Cancel(); return ValueTask.CompletedTask; }
}
