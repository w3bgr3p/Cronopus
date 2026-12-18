namespace Cronopus;

internal static class BasEngineWorkspace
{
    public static FileStream Lock(string projectRoot)
    {
        var project = new DirectoryInfo(Path.GetFullPath(projectRoot));
        RejectRedirect(project.Parent!);
        Directory.CreateDirectory(project.FullName);
        RejectRedirect(project);
        return File.Open(Path.Combine(project.FullName, ".engine.lock"), FileMode.OpenOrCreate,
            FileAccess.ReadWrite, FileShare.None);
    }

    public static void Clear(string projectRoot)
    {
        var project = new DirectoryInfo(Path.GetFullPath(projectRoot));
        RejectRedirect(project.Parent!);
        RejectRedirect(project);
        var engine = new DirectoryInfo(Path.Combine(project.FullName, "engine"));
        RejectRedirect(engine);
        if (engine.Exists) engine.Delete(recursive: true);
    }

    public static void Recover(string basRoot)
    {
        try
        {
            var bas = new DirectoryInfo(Path.GetFullPath(basRoot));
            RejectRedirect(bas);
            if (!bas.Exists) return;

            foreach (var project in bas.EnumerateDirectories())
            {
                if (!Guid.TryParseExact(project.Name, "N", out _) ||
                    (project.Attributes & FileAttributes.ReparsePoint) != 0 ||
                    !Directory.Exists(Path.Combine(project.FullName, "engine"))) continue;

                try
                {
                    using var lease = Lock(project.FullName);
                    Clear(project.FullName);
                }
                catch (IOException ex) when (ex.HResult is unchecked((int)0x80070020) or unchecked((int)0x80070021))
                {
                    // The engine is in use. Its owner cleans up after the run.
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    Console.WriteLine("BAS engine cleanup: " + ex.Message);
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            Console.WriteLine("BAS engine cleanup: " + ex.Message);
        }
    }

    private static void RejectRedirect(DirectoryInfo directory)
    {
        if (directory.Exists && (directory.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("Redirected BAS engine path: " + directory.FullName);
    }
}
