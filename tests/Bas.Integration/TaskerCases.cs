using System.Text.Json;
using Cronopus;

static class TaskerCases
{
    public static async Task Run(string root, string engine)
    {
        var folder = Path.Combine(root, "tasker");
        var store = new BridgeStore(Path.Combine(folder, "bridge"));
        var source = Path.Combine(folder, "smoke.xml");
        File.Copy(Path.Combine(AppContext.BaseDirectory, "fixtures", "smoke.xml"), source);
        var shared = Path.Combine(store.Root, "bas", "_engines", "engine", "31.1.0");
        BasEngineFiles.Prepare(Path.GetDirectoryName(engine)!, shared, CancellationToken.None);
        string id;
        await using (var legacy = new BasControlService(store))
            id = legacy.Save(new BasProjectEdit { Name = "Smoke", ProjectPath = source }).Id;
        var dbs = new DbConnectionService();
        dbs.Connect(new DbConfig { Type = "sqlite", SqlitePath = Path.Combine(folder, "tasks.db") });
        try
        {
            using var scheduler = new SchedulerService(dbs);
            await using var service = new BasControlService(store);
            scheduler.ConfigureBas(store, service);
            var db = dbs.GetDb();
            BasTaskStorage.Import(db, store);
            var tasker = new TaskerService(dbs, scheduler, folder);
            string Read(string field) => db.Get(field, "schedules", where: $"id='{id}'");
            if (Read("enabled") != "false" || Read("schedule_mode") != "off" || Read("executor") != "bas"
                || db.Query("SELECT COUNT(*) FROM schedules") != "1") throw new Exception("BAS import failed");
            async Task Post(string action, object body)
            {
                var reply = await tasker.InvokeAsync("POST", "/tasker/" + action, JsonSerializer.SerializeToElement(body), CancellationToken.None);
                if (reply.StatusCode != 200) throw new Exception(reply.Text);
            }
            async Task WaitForSuccess(string count)
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
                while (Read("runs_total") != count) await Task.Delay(150, timeout.Token);
                if (Read("runs_success") != count || !Read("last_output").Contains("Success(1)") ||
                    Directory.Exists(Path.Combine(store.Root, "bas", id, "engine"))) throw new Exception(Read("last_output"));
            }
            var inputs = TestProject.Create(folder);
            await Post("save", new { id, script_path = inputs, payload_values = """{"X":8}""" });
            if (!Read("payload_values").StartsWith("dpapi:")) throw new Exception("Unprotected BAS overrides");
            var payload = await tasker.InvokeAsync("GET", "/tasker/payload?id=" + id, null, CancellationToken.None);
            if (JsonDocument.Parse(payload.Text).RootElement.GetProperty("values").GetString() != """{"X":8}""")
                throw new Exception("Cannot read protected overrides");
            await Post("save", new { id, script_path = source, payload_values = "{}" });
            scheduler.Init();
            await Post("run", new { id });
            await WaitForSuccess("1");
            Console.WriteLine("PASS Tasker manual BAS run and workspace cleanup");
            await Post("save", new { id, enabled = "true", schedule_mode = "zp",
                schedule_json = """{"repeat":{"mode":"pause","min":0.05,"max":0.05},"end":{"mode":"count","min":1,"max":1}}""" });
            await WaitForSuccess("2");
            Console.WriteLine("PASS Tasker scheduled BAS run and native result");
        }
        finally { dbs.Disconnect(); }
    }
}
