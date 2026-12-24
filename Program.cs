/*
 * Copyright (C) 2026 [w3bgr3p]
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

using Cronopus;
using System.Diagnostics;
using System.Text;

// Логи содержат кириллицу и «ёлочки» из ZpRuntime. Без явной кодировки
// Console пишет в кодовой странице, доставшейся от родительского терминала,
// и всё непредставимое в ней подменяется на «?». Ставим UTF-8 до первой
// строки вывода. В try: у перенаправленного stdout консоли может не быть.
try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
try { Console.InputEncoding  = new UTF8Encoding(false); } catch { }

// MCP branches before configuration, database access, UI and scheduler startup.
if (args.Contains("--mcp", StringComparer.OrdinalIgnoreCase))
    return await Cronopus.Mcp.McpHost.RunAsync(args);

// Аналог -SelfTest из clipboard-heget.ps1: проверка преобразования без буфера,
// без хоткеев и без запуска сервера. Результат дублируется в файл: у WinExe
// stdout не всегда доходит до вызывающей консоли.
if (args.Contains("--clipconv-selftest"))
{
    var selfTestLines = new List<string>();
    int selfTestFailed = 0;
    foreach (var c in HeSelectorConverter.SelfTest())
    {
        selfTestLines.Add($"{(c.Passed ? "PASS" : "FAIL")}  {c.Name}");
        if (!c.Passed)
        {
            selfTestFailed++;
            selfTestLines.Add($"  expected: {c.Expected}");
            selfTestLines.Add($"  actual:   {c.Actual}");
        }
    }
    selfTestLines.Add(selfTestFailed == 0 ? "Self-test passed" : $"Self-test FAILED: {selfTestFailed}");

    foreach (var l in selfTestLines) Console.WriteLine(l);
    try { File.WriteAllLines(Path.Combine(AppContext.BaseDirectory, "clipconv-selftest.log"), selfTestLines); } catch { }
    return selfTestFailed == 0 ? 0 : 1;
}

// Dashboard startup alone activates staged updates; MCP and self-tests never do.
if (args.Contains("--import-legacy", StringComparer.OrdinalIgnoreCase))
{
    try { LegacyDataImport.Run(); return 0; }
    catch (Exception ex) { Console.Error.WriteLine($"Legacy data import failed: {ex.Message}"); return 1; }
}
using var dashboardInstance = DashboardInstance.TryAcquire(AppContext.BaseDirectory);
if (dashboardInstance == null)
{
    if (!args.Contains("--headless", StringComparer.OrdinalIgnoreCase))
    {
        try
        {
            using var connection = new Cronopus.Mcp.McpConnection(Cronopus.Mcp.McpOptions.Parse([]));
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            var origin = await connection.DashboardOrigin(timeout.Token);
            Process.Start(new ProcessStartInfo(new Uri(origin, "/?page=tasker").AbsoluteUri)
                { UseShellExecute = true })?.Dispose();
        }
        catch (Exception ex) { Console.Error.WriteLine($"Dashboard already running: {ex.Message}"); }
    }
    return 0;
}
if (AppUpdateService.TryApplyOnStartup(args)) return 0;

try
{

    LegacyDataImport.Run();
    Config.Init();
    try { WindowsStartup.Apply(Config.StartupConfig.StartWithWindows); }
    catch (Exception ex) { Console.WriteLine($"[startup] {ex.GetType().Name}: {ex.Message}"); }
    var logsConfig = Config.IsConfigured ? Config.LogsConfig : new LogsConfig { DashboardPort = "33333" };

    var dbConnectionService = new DbConnectionService();
    var _log = new Logger(logLevel: LogLevel.Error);

    // Недоступная база не должна ронять запуск: иначе до страницы Config,
    // где её и чинят, уже не добраться. Текст ошибки отдаёт /config/status.
    if (Config.IsConfigured)
    {
        try { dbConnectionService.Connect(Config.DbConfig, _log); }
        catch (Exception ex) { Console.WriteLine($"[db] {ex.GetType().Name}: {ex.Message}"); }
    }

    var dashboardService = new EmbeddedServer(logsConfig, dbConnectionService);
    var appUpdates = new AppUpdateService();
    dashboardService.RegisterHandler(new AppUpdateHandler(appUpdates));
    if (Config.IsConfigured)
    {
        dashboardService.RegisterHandler(new ZpOrchestratorHandler(dbConnectionService));
    }

    using var schedulerService = new SchedulerService(dbConnectionService, _log);
    schedulerService.ApiBaseUrl = $"http://localhost:{dashboardService.Port}";
    InternalTasks.Load();


    var watchdogService = new MemoryWatchdogService(_log);
    var clipboardService = new ClipboardConverterService(_log);

    dashboardService.RegisterHandler(new ZpOrchestratorHandler(dbConnectionService));
    var taskerService = new TaskerService(dbConnectionService, schedulerService, dashboardService.WwwrootPath);
    dashboardService.RegisterHandler(new SchedulerHandler(taskerService));
    using var mcpRuntime = new Cronopus.Mcp.McpRuntime(dashboardService.Port, dbConnectionService, taskerService, schedulerService);
    dashboardService.RegisterHandler(mcpRuntime);
    var bridgeStore = new BridgeStore();
    await using var history = new ResourceHistory(dbConnectionService, bridgeStore, schedulerService,
        message => _log.Warn(message, show: true));
    dashboardService.RegisterHandler(history);
    var bridgeHost = new BridgeHost(bridgeStore, taskerService, schedulerService);
    await using var basControl = bridgeHost.Bas;
    schedulerService.ConfigureBas(bridgeStore, basControl);
    dashboardService.RegisterHandler(new BridgeLocalHandler(bridgeStore, bridgeHost));
    dashboardService.RegisterHandler(new TaskControlHandler(schedulerService));
    dashboardService.RegisterHandler(new TasksControlHandler(schedulerService));
    dashboardService.RegisterHandler(new ZpDebugHandler());
    dashboardService.RegisterHandler(new ImportHandler(dbConnectionService));
    dashboardService.RegisterHandler(new CliplatesHandler(dbConnectionService));
    dashboardService.RegisterHandler(new MemoryWatchdogHandler(watchdogService));
    dashboardService.RegisterHandler(new ClipboardConverterHandler(clipboardService));

    dashboardService.Start();
    appUpdates.Start();
    mcpRuntime.Publish();
    schedulerService.Init();
    await history.Start();
    if (bridgeStore.State.Settings.Enabled)
    { try { await bridgeHost.StartAsync(CancellationToken.None); } catch (Exception ex) { Console.WriteLine("Remote Tasker failed: " + ex.Message); } }

    // Базу меняют и на лету со страницы Config: в новой базе нужны те же таблицы.
    dbConnectionService.Connected += db =>
    {
        SchedulerService.PrepareTables(db);
        dashboardService.ReinitHandlers();
    };

    int port = dashboardService.Port;
    string startUrl = dbConnectionService.IsConnected
        ? $"http://localhost:{port}/?page=tasker"
        : $"http://localhost:{port}/?page=config";

    var exitTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
#if WINDOWS
    DashboardOverlay.ExitRequested += () => exitTcs.TrySetResult();
#endif
    var headless=args.Contains("--headless",StringComparer.OrdinalIgnoreCase);
    if(!headless)
    {
#if WINDOWS
        DashboardOverlay.Open(startUrl);
#else
        OpenBrowser(startUrl);
#endif
    }
    Console.WriteLine("Dashboard: "+startUrl);

    Console.CancelKeyPress+=(_,e)=>{e.Cancel=true;exitTcs.TrySetResult();};

    if(!headless)_ = Task.Run(() =>
    {
        Console.ReadKey(true);
        exitTcs.TrySetResult();
    });

    await exitTcs.Task;
    await history.DisposeAsync();
    schedulerService.Dispose();
    await bridgeHost.StopAsync(CancellationToken.None);
    watchdogService.Dispose();
    clipboardService.Dispose();
}
catch (Exception ex)
{
    var crashLog = Path.Combine(AppContext.BaseDirectory, "crash.log");
    File.WriteAllText(crashLog, $"{DateTime.Now}\n{ex}");

#if WINDOWS
    System.Windows.Forms.MessageBox.Show(
        $"Startup failed:\n{ex.Message}\n\nDetails: {crashLog}",
        "Cronopus",
        System.Windows.Forms.MessageBoxButtons.OK,
        System.Windows.Forms.MessageBoxIcon.Error);
#else
    Console.Error.WriteLine($"Startup failed: {ex.Message}");
    Console.Error.WriteLine($"Details: {crashLog}");
#endif
}

// Ключ --clipconv-selftest возвращает код явно, поэтому точка входа стала int-возвращающей:
// компилятор требует возврат на всех путях (CS0161). Ноль — прежнее поведение.
return 0;

#if !WINDOWS
static void OpenBrowser(string url)
{
    try
    {
        Process.Start(new ProcessStartInfo
        {
            FileName        = "xdg-open",
            Arguments       = url,
            UseShellExecute = false
        });
    }
    catch { }
    Console.WriteLine($"Dashboard: {url}");
}
#endif
