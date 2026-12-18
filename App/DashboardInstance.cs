using System.Security.Cryptography;
using System.Text;

namespace Cronopus;

internal static class DashboardInstance
{
    public static Mutex? TryAcquire(string directory)
    {
        var path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        if (OperatingSystem.IsWindows()) path = path.ToUpperInvariant();
        var key = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(path)));
        var prefix = OperatingSystem.IsWindows() ? @"Global\" : "";
        // Keep the handle alive across awaits without taking thread-affine ownership.
        var handle = new Mutex(false, prefix + "Cronopus.Dashboard." + key, out var created);
        if (created) return handle;
        handle.Dispose();
        return null;
    }
}
