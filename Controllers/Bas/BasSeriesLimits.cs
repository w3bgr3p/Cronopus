using System.Text.RegularExpressions;

namespace Cronopus;

public sealed record BasSeriesLimits(int Threads, int Count)
{
    internal string Marker { get; } = "CronopusEnd" + Guid.NewGuid().ToString("N");

    // RunStage accepts separate success and failure ceilings. Reserve a shared ticket
    // synchronously before any project action. Fail(..., true) retires an excess
    // worker without replacing it or interrupting other workers still in the project.
    // A project with OnApplicationStart begins with "_call(_on_start, null,function(){ rest })":
    // BAS runs one extra startup pass that stops inside _on_start, so the ticket is reserved
    // inside that callback. Reserving it before would spend an execution on the startup pass.
    // No ")!" may appear in this code: BAS reads it as an await marker, even in strings.
    internal string Prelude => Count == int.MaxValue ? "var cronopus_section = section;\n" : $$"""
        function cronopus_section(t,s,f,m,w,c){
            var ticket='var __cronopusTicket=Number(P("{{Marker}}","n")||0)+1; PSet("{{Marker}}","n",String(__cronopusTicket)); if(__cronopusTicket>{{Count}}){ScriptWorker.Fail("{{Marker}}",true);';
            var body=_get_function_body(w), start=/_call\(\s*_on_start\s*,\s*null\s*,\s*function\s*\(\s*\)\s*\{/.exec(body);
            var at=start ? start.index+start[0].length : 0;
            var code=start ? body.slice(0,at)+ticket+'return;}'+body.slice(at) : ticket+'}else{'+body+'\n}';
            MultiScriptWorker.RunStage(t,s,f,m,code,_get_function_body(c));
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
