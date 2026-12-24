using System.Diagnostics;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Cronopus;

public sealed record HistorySettings(bool Enabled = true, int IntervalSeconds = 20, int RetentionHours = 48);

public sealed class ResourceHistory(DbConnectionService database, BridgeStore bridge, SchedulerService scheduler,
    Action<string> warn, string? configPath = null) : IScriptHandler, IAsyncDisposable
{
    private readonly BridgeClient client = new(bridge);
    private readonly string path = configPath ?? Path.Combine(AppContext.BaseDirectory,"appsettings.secrets.json");
    private readonly SemaphoreSlim changes = new(1);
    private readonly System.Runtime.CompilerServices.ConditionalWeakTable<Db,ResourceHistoryStore> stores = new();
    private CancellationTokenSource stop = new();
    private Task loop = Task.CompletedTask;
    private volatile HistorySettings settings = new();
    private bool disposed;
    public string PathPrefix => "/resource-history";
    public void Init() { }

    private JsonObject ConfigFile() => File.Exists(path) ? JsonNode.Parse(File.ReadAllText(path))!.AsObject() : new();

    public async Task Start()
    {
        try { await Configure(ConfigFile()["ResourceHistory"]?.Deserialize<HistorySettings>() ?? new(), false); }
        catch (Exception e) { warn($"[ResourceHistory] {e.GetType().Name} loading settings"); }
    }

    public async Task Configure(HistorySettings value, bool persist = true)
    {
        if (value.IntervalSeconds is < 1 or > 86400 || value.RetentionHours is < 0 or > 87600)
            throw new ArgumentException("Invalid interval or retention");
        await changes.WaitAsync();
        try
        {
            if (disposed) return;
            if (persist)
            {
                var file = ConfigFile();
                file["ResourceHistory"] = JsonSerializer.SerializeToNode(value);
                var temp = path + ".history.tmp";
                File.WriteAllText(temp,file.ToJsonString(new JsonSerializerOptions { WriteIndented=true }));
                File.Move(temp,path,true);
            }
            await Stop();
            settings = value;
            stop = new();
            if (value.Enabled && value.RetentionHours > 0)
                loop = Task.Run(() => Run(value,stop.Token));
        }
        finally { changes.Release(); }
    }

    private async Task Stop()
    {
        stop.Cancel();
        await loop;
        stop.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        await changes.WaitAsync();
        try { if (!disposed) { disposed = true; await Stop(); } }
        finally { changes.Release(); }
    }

    private ResourceHistoryStore Store(Db db) => stores.GetValue(db,d => new(d));

    private async Task Run(HistorySettings cfg, CancellationToken ct)
    {
        var active = new Dictionary<string,Task>();
        var cleanup = Task.CompletedTask;
        Db? previous = null;
        var nextCleanup = DateTimeOffset.MinValue;
        var tick = DateTimeOffset.UtcNow;
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(cfg.IntervalSeconds));
        try
        {
            do
            {
                try
                {
                    if (database.TryGetDb(out var db))
                    {
                        var store = Store(db!);
                        var now = DateTimeOffset.UtcNow;
                        if (Math.Abs((now-tick).TotalSeconds) >= cfg.IntervalSeconds)
                            tick = now; // Resume after sleep without backfilling missing polls.
                        if (cleanup.IsCompleted && (previous != db || now >= nextCleanup))
                        {
                            previous = db;
                            nextCleanup = now.AddHours(1);
                            cleanup = Task.Run(() => Guard(() => store.Prune(now.AddHours(-cfg.RetentionHours).ToUnixTimeMilliseconds(),ct)));
                        }
                        var ts = tick.ToUnixTimeMilliseconds();
                        foreach (var id in bridge.State.Connections.ToArray().Select(x => x.Id).Prepend("local"))
                            if (!active.TryGetValue(id,out var last) || last.IsCompleted)
                                active[id] = Task.Run(() => Guard(() => Poll(store,id,ts,ct)));
                    }
                }
                catch (Exception e) { warn($"[ResourceHistory] {e.GetType().Name} scheduling"); }
                tick = tick.AddSeconds(cfg.IntervalSeconds);
            } while (await timer.WaitForNextTickAsync(ct));
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        finally { await Task.WhenAll(active.Values.Append(cleanup)); }
    }

    private async Task Guard(Func<Task> work)
    {
        try { await work(); }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (Exception e) { warn($"[ResourceHistory] storage failed: {e.GetType().Name} {e.Message}"); }
    }

    public Func<string,CancellationToken,Task<HttpResponseMessage>>? RemoteRequest { get; init; }
    public TimeSpan Timeout { get; init; } = TimeSpan.FromSeconds(15);

    private async Task Poll(ResourceHistoryStore store,string id,long ts,CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(Timeout);
        var token = deadline.Token;
        var clock = Stopwatch.StartNew();
        SchedulerService.ResourceSnapshot? sample = null;
        Task<SchedulerService.ResourceSnapshot>? local = null;
        string? error = null;
        try
        {
            token.ThrowIfCancellationRequested();
            if (id == "local")
            {
                local = Task.Run(scheduler.GetResources,token);
                sample = await local.WaitAsync(token);
            }
            else
            {
                using var response = await (RemoteRequest?.Invoke(id,token) ??
                    client.SendAsync(id,HttpMethod.Get,"/bridge/v1/tasker/resources",null,token));
                var body = await response.Content.ReadAsStringAsync(token);
                if (!response.IsSuccessStatusCode)
                    error = $"HTTP {(int)response.StatusCode} {response.ReasonPhrase} {body}";
                else
                    sample = JsonSerializer.Deserialize<SchedulerService.ResourceSnapshot>(body,JsonSerializerOptions.Web)
                        ?? throw new JsonException("Empty snapshot");
                if (sample is { Tasks: null }) throw new JsonException("Missing tasks");
            }
        }
        catch (Exception e)
        {
            sample = null;
            error = $"{e.GetType().Name}: {e.Message}";
        }
        clock.Stop();
        try
        {
            ct.ThrowIfCancellationRequested();
            if (error != null)
            {
                foreach (var connection in bridge.State.Connections.ToArray())
                    if (!string.IsNullOrEmpty(connection.Secret))
                        error = error.Replace(connection.Secret,"[redacted]");
                error = System.Text.RegularExpressions.Regex.Replace(error,
                    """(?i)(bearer\s+|(?:token|secret|password|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',}]+""",
                    "$1[redacted]");
            }
            store.Save(ts,id,clock.ElapsedMilliseconds,sample,error);
        }
        finally
        {
            // Local process enumeration is synchronous. Keep the slot until it really exits.
            if (local != null && !local.IsCompleted) await local;
        }
    }

    public async Task<bool> HandleRequest(HttpListenerContext context)
    {
        var request = context.Request;
        var response = context.Response;
        try
        {
            var route = request.Url!.AbsolutePath;
            if (route == PathPrefix && request.HttpMethod == "GET")
                await HttpHelpers.WriteJson(response,Store(database.GetDb()).Read(request.QueryString));
            else if (route == PathPrefix+"/config" && request.HttpMethod is "POST" or "GET")
            {
                if (request.HttpMethod == "POST")
                {
                    if (request.Headers["X-Bridge-Local"] != "1" || !request.IsLocal)
                        throw new UnauthorizedAccessException();
                    await Configure(await JsonSerializer.DeserializeAsync<HistorySettings>(request.InputStream)
                        ?? throw new ArgumentException("settings"));
                }
                await HttpHelpers.WriteJson(response,settings);
            }
            else response.StatusCode = 404;
        }
        catch (Exception e)
        {
            response.StatusCode = e is UnauthorizedAccessException ? 403 :
                e is ArgumentException or FormatException or JsonException ? 400 : 500;
            await HttpHelpers.WriteJson(response,new { error = response.StatusCode == 400 ? e.Message : "History unavailable" });
        }
        return true;
    }
}
