using System.Text.RegularExpressions;

namespace Cronopus;

public sealed record BasSeriesLimits(int Threads, int Count)
{
    internal string Marker { get; } = "CronopusEnd" + Guid.NewGuid().ToString("N");

    // RunStage accepts separate success and failure ceilings. Reserve a shared ticket
    // synchronously before any project action. Fail(..., true) retires an excess
    // worker without replacing it or interrupting other workers still in the project.
    internal string Prelude => Count == int.MaxValue ? "var cronopus_section = section;\n" : $$"""
        function cronopus_section(t,s,f,m,w,c){
            var guard='var __cronopusTicket=Number(P("{{Marker}}","n")||0)+1; PSet("{{Marker}}","n",String(__cronopusTicket)); if(__cronopusTicket>{{Count}}){ScriptWorker.Fail("{{Marker}}",true);}else{';
            MultiScriptWorker.RunStage(t,s,f,m,guard+_get_function_body(w)+'\n}',_get_function_body(c));
        }

        """;

    internal string NormalizeReport(string report)
    {
        var retired = 0;
        var clean = Regex.Replace(report, $@"(?m)^[ \t]*(\d+) - {Marker}\r?\n", match =>
        {
            retired += int.Parse(match.Groups[1].Value);
            return "";
        });
        if (retired == 0) return report;
        return Regex.Replace(clean, @"(?m)^Fails\((\d+)\)", match =>
            $"Fails({int.Parse(match.Groups[1].Value) - retired})");
    }
}
