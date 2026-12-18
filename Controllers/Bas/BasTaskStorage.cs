using System.Security.Cryptography;
using System.Text;

namespace Cronopus;

public static class BasTaskStorage
{
    private const string Prefix = "dpapi:";

    internal static string Protect(string values)
    {
        if (string.IsNullOrWhiteSpace(values) || values == "{}") return "{}";
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("BAS requires Windows");
        return Prefix + Convert.ToBase64String(ProtectedData.Protect(
            Encoding.UTF8.GetBytes(values), null, DataProtectionScope.CurrentUser));
    }

    internal static string Read(string values)
    {
        if (string.IsNullOrWhiteSpace(values)) return "{}";
        if (!values.StartsWith(Prefix, StringComparison.Ordinal)) return values;
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("BAS requires Windows");
        return Encoding.UTF8.GetString(ProtectedData.Unprotect(
            Convert.FromBase64String(values[Prefix.Length..]), null, DataProtectionScope.CurrentUser));
    }

    public static void Import(Db db, BridgeStore store)
    {
        const string source = "bas-projects.bin";
        const string marker = "bas-tasker-import.bin";
        if (!File.Exists(Path.Combine(store.Root, source))) return;
        var imported = File.Exists(Path.Combine(store.Root, marker))
            ? store.ReadPrivate<HashSet<string>>(marker) : new();
        var projects = store.ReadPrivate<List<BasProject>>(source);
        foreach (var project in projects)
        {
            if (imported.Contains(project.Id)) continue;
            if (!Guid.TryParseExact(project.Id, "N", out _)) throw new InvalidDataException("Invalid BAS project ID");
            var id = project.Id;
            var where = $"id='{id}'";
            if (string.IsNullOrEmpty(db.Get("id", "schedules", where: where)))
            {
                db.InsertDic(new Dictionary<string, string>
                {
                    ["id"] = id, ["name"] = project.Name, ["executor"] = "bas",
                    ["script_path"] = project.ProjectPath, ["enabled"] = "false",
                    ["schedule_mode"] = "off", ["max_threads"] = "1",
                    ["payload_values"] = Protect(project.Parameters), ["payload_schema"] = "[]",
                    ["edit_version"] = Guid.NewGuid().ToString("N")
                }, "schedules", thrw: true);
            }
            if (db.Get("executor", "schedules", where: where) != "bas" ||
                db.Get("script_path", "schedules", where: where) != project.ProjectPath ||
                Read(db.Get("payload_values", "schedules", where: where)) != project.Parameters)
                throw new InvalidDataException($"Cannot verify imported BAS project {id}");
            imported.Add(id);
            store.SavePrivate(marker, imported);
        }
    }
}
