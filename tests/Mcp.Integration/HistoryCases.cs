using Cronopus;
using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Collections.Specialized;

static class HistoryCases
{
    public static async Task Run(string root, DbConnectionService dbs, SchedulerService scheduler)
    {
        var bridge = new BridgeStore(Path.Combine(root,"history-bridge"));
        foreach (var id in new[]{"good","bad","slow"})
            bridge.State.Connections.Add(new BridgeConnection { Id=id, Secret="test-secret" });
        var snapshot = new SchedulerService.ResourceSnapshot(new() {
            ["busy"]=new(2,4,123,5), ["idle"]=new(0,0,0,0)
        },2,4,123,5,0,77) { Machine = new(73,4000,8000) };
        int calls = 0, active = 0, overlap = 0;
        var path = Path.Combine(root,"history.json");
        await using var history = new ResourceHistory(dbs,bridge,scheduler,Console.WriteLine,path)
        {
            Timeout = TimeSpan.FromMilliseconds(1300),
            RemoteRequest = async (id,ct) =>
            {
                Interlocked.Increment(ref calls);
                if (id=="slow")
                {
                    if (Interlocked.Increment(ref active)>1) overlap++;
                    try { await Task.Delay(-1,ct); }
                    finally { Interlocked.Decrement(ref active); }
                }
                return id=="bad" ? new HttpResponseMessage(HttpStatusCode.GatewayTimeout)
                    { Content=new StringContent("unavailable test-secret") } :
                    new HttpResponseMessage(HttpStatusCode.OK) { Content=JsonContent.Create(snapshot) };
            }
        };
        await history.Configure(new(true,1,48));
        await Task.Delay(2400);
        await history.Configure(new(true,1,0));
        var count = calls;
        await Task.Delay(1100);
        if (calls!=count || active!=0 || overlap!=0) throw new Exception("history stop/overlap");
        await history.Start();
        var store = new ResourceHistoryStore(dbs.GetDb());
        JsonElement Read(NameValueCollection q) => JsonSerializer.SerializeToElement(store.Read(q));
        var all = Read(new() { ["include_tasks"]="true" });
        var rows = all.GetProperty("rows").EnumerateArray().ToArray();
        var good = rows.Where(r=>r.GetProperty("node").GetString()=="good").ToArray();
        if (good.Length<2 || good[0].GetProperty("cpu_pct").GetDouble()!=73 ||
            good[0].GetProperty("tasks").EnumerateObject().Single().Name!="busy" ||
            !rows.Any(r=>r.GetProperty("error").GetString()?.Contains("504 Gateway Timeout unavailable")==true) ||
            !rows.Any(r=>r.GetProperty("error").GetString()?.Contains("CanceledException")==true) ||
            all.ToString().Contains("test-secret")) throw new Exception(all.ToString());
        var page = Read(new() { ["limit"]="1", ["step_seconds"]="60",
            ["from"]=good[0].GetProperty("utc").GetString() });
        var next = Read(new() { ["limit"]="1", ["step_seconds"]="60",
            ["cursor"]=page.GetProperty("next_cursor").GetString() });
        if (next.GetProperty("rows")[0].GetProperty("node").GetString()==
            page.GetProperty("rows")[0].GetProperty("node").GetString()) throw new Exception("cursor");
        store.Save(1,"old",1,snapshot,null);
        await store.Prune(2,default);
        if (Read(new(){["node"]="old"}).GetProperty("coverage").GetArrayLength()!=0 || calls!=count)
            throw new Exception("retention/restart");
        Console.WriteLine("PASS history parallel polling, failures, cancellation, persistence, pruning and cursor");
        if (Environment.GetEnvironmentVariable("CRONOPUS_HISTORY_SIZE")=="1")
        {
            var file = Path.Combine(root,"size.db");
            var fixture = new DbConnectionService();
            fixture.Connect(new DbConfig { Type="sqlite", SqlitePath=file });
            var sizeStore = new ResourceHistoryStore(fixture.GetDb());
            var random = new Random(42);
            for (int i=0;i<3;i++)
            {
                var ids = Enumerable.Range(0,50).Select(_=>Guid.NewGuid().ToString("N")).ToArray();
                for (int j=0;j<100;j++)
                {
                    var tasks = ids.ToDictionary(id=>id,id=>new SchedulerService.TaskResources(
                        random.Next(1,5),random.Next(5,15),random.Next(20,800),random.Next(100)/10d));
                    sizeStore.Save(1798000000000L+j*20000,i.ToString(),42,snapshot with { Tasks=tasks },null);
                }
            }
            Console.WriteLine($"History size: {new FileInfo(file).Length} bytes per 300 samples");
            fixture.Disconnect();
        }
    }
}
