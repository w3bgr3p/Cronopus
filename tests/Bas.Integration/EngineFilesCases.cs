using Cronopus;

static class EngineFilesCases
{
    public static async Task RunCleanup(string root, string projectPath)
    {
        var basRoot = Path.Combine(root, "engine-cleanup", "bas");
        var shared = Path.Combine(basRoot, "_engines", "engine", "31.1.0");
        Directory.CreateDirectory(shared);
        File.WriteAllText(Path.Combine(shared, "FastExecuteScript.exe"), "invalid native test executable");
        var projectRoot = Path.Combine(basRoot, Guid.NewGuid().ToString("N"));
        var project = new BasProject(Path.GetFileName(projectRoot), "1", "Cleanup", projectPath, "{}", 1);
        await using var client = new BasControlClient(projectRoot);
        await client.StartAsync(project, CancellationToken.None);
        try
        {
            await client.RunAsync(System.Text.Json.JsonSerializer.SerializeToElement(new { }), 1, CancellationToken.None);
            throw new Exception("Invalid native test executable unexpectedly ran");
        }
        catch (System.ComponentModel.Win32Exception) { }
        if (Directory.Exists(Path.Combine(projectRoot, "engine")))
            throw new Exception("Failed BAS launch left its private engine on disk");
        if (!File.Exists(Path.Combine(shared, "FastExecuteScript.exe")) || !Directory.Exists(Path.Combine(projectRoot, "runs")))
            throw new Exception("BAS cleanup removed the shared engine or run output");
        Console.WriteLine("PASS failed native BAS launch removes its private engine and preserves shared files and output");

        var stale = Path.Combine(basRoot, Guid.NewGuid().ToString("N"));
        var busy = Path.Combine(basRoot, Guid.NewGuid().ToString("N"));
        foreach (var directory in new[] { stale, busy })
        {
            Directory.CreateDirectory(Path.Combine(directory, "engine", "31.1.0", "Worker.28"));
            Directory.CreateDirectory(Path.Combine(directory, "runs"));
        }
        using var busyLease = File.Open(Path.Combine(busy, ".engine.lock"), FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None);
        await using var service = new BasControlService(new BridgeStore(Path.GetDirectoryName(basRoot)!));
        var saved = service.Save(new BasProjectEdit { Name = "Recovery", ProjectPath = projectPath });
        service.Run(saved.Id, 1);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (service.Runs(saved.Id).Single().Status is "starting" or "running") await Task.Delay(20, timeout.Token);
        if (Directory.Exists(Path.Combine(stale, "engine")) || !Directory.Exists(Path.Combine(stale, "runs"))
            || !Directory.Exists(Path.Combine(busy, "engine")) || !File.Exists(Path.Combine(shared, "FastExecuteScript.exe")))
            throw new Exception("Startup recovery did not isolate stale private engines from active engines, output and shared files");
        Console.WriteLine("PASS BAS startup reclaims stale project engines and skips active leases");
    }

    public static void Run(string root)
    {
        var source = Path.Combine(root, "engine-source");
        var target = Path.Combine(root, "engine-copy");
        foreach (var directory in new[] { "c", "s", "ex/d/extension/_metadata" })
            Directory.CreateDirectory(Path.Combine(source, directory));
        File.WriteAllText(Path.Combine(source, "FastExecuteScript.exe"), "engine");
        File.WriteAllText(Path.Combine(source, "settings.ini"), "default");
        BasEngineFiles.Prepare(source, target, CancellationToken.None);
        foreach (var directory in new[] { "c", "s", "ex/d/extension/_metadata" })
            if (!Directory.Exists(Path.Combine(target, directory))) throw new Exception("Engine clone lost empty BAS directory: " + directory);
        // Existing v1 runtimes must be repaired without replacing their local settings.
        Directory.Delete(Path.Combine(target, "c"));
        Directory.Delete(Path.Combine(target, "s"));
        File.WriteAllText(Path.Combine(target, ".cronopus-ready"), "1");
        File.WriteAllText(Path.Combine(target, "settings.ini"), "private runtime");
        BasEngineFiles.Prepare(source, target, CancellationToken.None);
        if (!Directory.Exists(Path.Combine(target, "c")) || !Directory.Exists(Path.Combine(target, "s")))
            throw new Exception("Existing runtime did not regain BAS service directories");
        if (File.ReadAllText(Path.Combine(target, "settings.ini")) != "private runtime")
            throw new Exception("Directory migration replaced runtime settings");
        if (File.ReadAllText(Path.Combine(source, "settings.ini")) != "default") throw new Exception("Engine source was modified");
        Console.WriteLine("PASS empty BAS engine directories survive cloning and existing runtime migration");
    }
}
