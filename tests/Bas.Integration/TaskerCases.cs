using System.Text.Json;
using Cronopus;

static class TaskerCases
{
    public static async Task Run(string root, string engine)
    {
        var folder = Path.Combine(root, "tasker");
        var store = new BridgeStore(Path.Combine(folder, "bridge"));
        var source = Path.Combine(folder, "smoke.xml");
        // Scripts with OnApplicationStart get an extra startup pass from BAS; it must not use up a Tasker execution.
        var original = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "fixtures", "mixed-results.xml"))
            .Replace("function(){", "function(){\nfunction OnApplicationStart(){}\n_call(_on_start, null)!");
        File.WriteAllText(source, original);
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
            async Task WaitForResults(string count, string successes)
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(3));
                while (Read("runs_total") != count || Read("status") == "running") await Task.Delay(150, timeout.Token);
                if (Read("runs_success") != successes || !Read("last_output").Contains(count == "5" ? "Success(3)" : "Success(1)") ||
                    Directory.GetDirectories(folder, "smoke.xml.attempt-*").Length != int.Parse(count) ||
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
            await Post("run", new { id, count = 5 });
            await WaitForResults("5", "3");
            var runs = Path.Combine(store.Root, "bas", id, "runs");
            if (Directory.GetDirectories(runs).Length != 1 || !Read("last_output").Contains("Fails(2)"))
                throw new Exception("Expected one engine for five mixed attempts: " + Read("last_output"));
            Console.WriteLine("PASS one BAS engine, five manual attempts, three successes and two intentional failures");
            await Post("save", new { id, enabled = "true", schedule_mode = "zp",
                schedule_json = """{"repeat":{"mode":"pause","min":0.05,"max":0.05},"end":{"mode":"count","min":1,"max":1}}""" });
            await WaitForResults("6", "4");
            if (File.ReadAllText(source) != original) throw new Exception("Source limits changed");
            Console.WriteLine("PASS Tasker scheduled BAS run and native result");
            await Post("save", new { id, enabled = "false", schedule_mode = "off" });
            File.WriteAllText(source, original.Replace("section_end()!", "fail(\"Intentional test failure\")!"));
            await Post("run", new { id });
            using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(2));
            while (Read("runs_total") != "7" || Read("status") == "running") await Task.Delay(150, deadline.Token);
            if (Read("runs_success") != "4" || !Read("last_output").Contains("Fails(1)"))
                throw new Exception(Read("last_output"));
            Console.WriteLine("PASS single failed BAS attempt without internal retries");

            var parallel = original.Replace("section(1,3,3", "section(1,1000000,1000000")
                .Replace("section_end()!", "var cron_wait=sleep; cron_wait(800)!\n    section_end()!");
            File.WriteAllText(source, parallel);
            await Post("save", new { id, enabled = "true", max_threads = "2", schedule_mode = "zp",
                sched_runs = "0", schedule_json = """{"repeat":{"mode":"back_to_back"},"end":{"mode":"count","min":5,"max":5}}""" });
            if (Read("max_threads") != "2") throw new Exception("BAS thread setting lost");
            while (Read("runs_total") == "7") await Task.Delay(100, deadline.Token);
            if (Read("status") != "running" || Read("runs_total") == "12") throw new Exception("No live results");
            while (Read("status") == "running") await Task.Delay(100, deadline.Token);
            if (Read("runs_total") != "12" || Read("runs_success") != "9" || Read("sched_runs") != "5"
                || !Read("last_output").Contains("Thread #2") || Directory.GetDirectories(runs).Length != 4
                || File.ReadAllText(source) != parallel) throw new Exception(Read("last_output"));
            Console.WriteLine("PASS back-to-back: two threads, five live results, one PID");
            await Post("save", new { id, sched_runs = "0",
                schedule_json = """{"repeat":{"mode":"back_to_back"},"end":{"mode":"never"}}""" });
            while (Read("runs_total") == "12") await Task.Delay(100, deadline.Token);
            await Post("save", new { id, enabled = "false", schedule_mode = "off" });
            while (Read("status") == "running") await Task.Delay(100, deadline.Token);
            if (Directory.GetDirectories(runs).Length != 5 || !Read("last_output").Contains("Schedule stopped")
                || Directory.Exists(Path.Combine(store.Root, "bas", id, "engine")))
                throw new Exception(Read("last_output"));
            Console.WriteLine("PASS continuous BAS stops when schedule is disabled");
            scheduler.PauseTask(id, true);
            await Post("run", new { id, count = 2 });
            await Post("run", new { id, count = 3 });
            var groups = scheduler.GetQueueItems(db, id).GroupBy(row => row["series_id"]).Select(g => g.Count()).Order();
            if (!groups.SequenceEqual(new[] { 2, 3 })) throw new Exception("Queued BAS series merged");
            scheduler.PauseTask(id, false);
            var target = (int.Parse(Read("runs_total")) + 6).ToString();
            await Post("run", new { id });
            while (Read("runs_total") != target || Read("status") == "running") await Task.Delay(100, deadline.Token);
            if (Directory.GetDirectories(runs).Length != 8 || scheduler.GetQueueItems(db, id).Count != 0)
                throw new Exception("Wrong number of BAS launches after resume");
            Console.WriteLine("PASS queued commands retain separate series and finish all queue entries");
        }
        finally { dbs.Disconnect(); }
    }
}
