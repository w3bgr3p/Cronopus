using System.Text;
using System.Text.RegularExpressions;

namespace Cronopus;

public sealed partial class BasControlClient
{
    private static readonly Regex Outcome = new(
        @"^~~CUSTOM~LOG~~\[(?:\+\]\[green|\-\]\[red)\](?:\[\d+\])?\[\d\d:\d\d:\d\d\] Thread #\d+ : Thread (succeeded|ended) with message """,
        RegexOptions.CultureInvariant);

    private void ReadLogs(string folder, Dictionary<string, long> offsets)
    {
        var options = new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = true };
        foreach (var file in Directory.EnumerateFiles(folder, "*.txt", options).Take(500))
        {
            if (Series != null && Path.GetDirectoryName(file) == Path.Combine(folder, "bas_reports")) continue;
            try
            {
                using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                var offset = offsets.GetValueOrDefault(file);
                if (stream.Length < offset) offset = 0;
                if (stream.Length == offset) continue;
                var native = Series != null && Path.GetDirectoryName(file) == Path.Combine(folder, "log");
                stream.Position = native ? offset : Math.Max(offset, stream.Length - 65536);
                var bytes = new byte[(int)Math.Min(1024 * 1024, stream.Length - stream.Position)]; stream.ReadExactly(bytes);
                var text = Encoding.UTF8.GetString(bytes);
                // Retain a partial UTF-8 line for the next poll rather than corrupting its characters.
                var end = text.LastIndexOf('\n');
                if (end < 0) { if (bytes.Length == 1024 * 1024) offsets[file] = stream.Position; continue; }
                var complete = text[..(end + 1)];
                offsets[file] = stream.Position - bytes.Length + Encoding.UTF8.GetByteCount(complete);
                foreach (var line in complete.Split('\n', StringSplitOptions.RemoveEmptyEntries))
                {
                    if (Series != null && line.Contains(Series.Marker)) continue;
                    if (native && Outcome.Match(line.TrimStart('\uFEFF')) is { Success: true } result)
                        AttemptFinished?.Invoke(result.Groups[1].Value == "succeeded");
                    Log("log", Path.GetRelativePath(folder, file) + " · " + line.TrimEnd('\r'));
                }
            }
            catch (IOException) { }
        }
    }
}
