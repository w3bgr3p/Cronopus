using System.Data.Common;
using System.IO.Compression;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Npgsql;

namespace Cronopus;

public sealed class ResourceHistoryStore(Db db)
{
    private readonly object schemaLock = new();
    private volatile bool ready;

    private DbConnection Open()
    {
        bool pg = db.Mode == dbMode.Postgre;
        DbConnection c = pg ? new NpgsqlConnection(db.Source) :
            new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = db.Source, DefaultTimeout = 2 }.ToString());
        try
        {
            c.Open();
            if (!ready) lock (schemaLock)
            {
                if (!ready)
                {
                    using var cmd = c.CreateCommand();
                    cmd.CommandText = $"""
                        CREATE TABLE IF NOT EXISTS resource_history (
                          id {(pg ? "BIGSERIAL" : "INTEGER")} PRIMARY KEY,
                          ts BIGINT NOT NULL, node TEXT NOT NULL, ok INTEGER NOT NULL,
                          latency_ms BIGINT, error TEXT, cpu DOUBLE PRECISION, ram BIGINT,
                          total BIGINT, instances INTEGER, processes INTEGER, master BIGINT,
                          tasks {(pg ? "BYTEA" : "BLOB")});
                        CREATE INDEX IF NOT EXISTS rh_time ON resource_history(ts,id);
                        CREATE INDEX IF NOT EXISTS rh_node ON resource_history(node,ts);
                        """;
                    cmd.ExecuteNonQuery();
                    ready = true;
                }
            }
            return c;
        }
        catch { c.Dispose(); throw; }
    }

    private static void Bind(DbCommand cmd, string name, object? value)
    {
        var p = cmd.CreateParameter();
        p.ParameterName = name;
        p.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(p);
    }

    public void Save(long ts, string node, long elapsed, SchedulerService.ResourceSnapshot? snapshot, string? error)
    {
        using var bytes = new MemoryStream();
        if (snapshot != null)
        {
            using var zip = new BrotliStream(bytes, CompressionLevel.Fastest, true);
            JsonSerializer.Serialize(zip, snapshot.Tasks.Where(t => t.Value.Instances > 0).ToDictionary());
        }
        using var c = Open();
        using var cmd = c.CreateCommand();
        cmd.CommandText = """
            INSERT INTO resource_history(ts,node,ok,latency_ms,error,cpu,ram,total,instances,processes,master,tasks)
            VALUES (@ts,@node,@ok,@elapsed,@error,@cpu,@ram,@total,@instances,@processes,@master,@tasks)
            """;
        Bind(cmd,"ts",ts);
        Bind(cmd,"node",node);
        Bind(cmd,"ok",snapshot == null ? 0 : 1);
        Bind(cmd,"elapsed",elapsed);
        Bind(cmd,"error",error);
        Bind(cmd,"cpu",snapshot?.Machine?.CpuPct);
        Bind(cmd,"ram",snapshot?.Machine?.MemoryMB);
        Bind(cmd,"total",snapshot?.Machine?.TotalMemoryMB);
        Bind(cmd,"instances",snapshot?.Instances);
        Bind(cmd,"processes",snapshot?.Processes);
        Bind(cmd,"master",snapshot?.MasterMB);
        Bind(cmd,"tasks",snapshot == null ? null : bytes.ToArray());
        cmd.ExecuteNonQuery();
    }

    public async Task Prune(long cutoff, CancellationToken ct)
    {
        using var c = Open();
        using var cmd = c.CreateCommand();
        cmd.CommandText = "DELETE FROM resource_history WHERE id IN (SELECT id FROM resource_history WHERE ts < @cut ORDER BY ts LIMIT 200)";
        Bind(cmd,"cut",cutoff);
        while (await cmd.ExecuteNonQueryAsync(ct) == 200) await Task.Delay(50,ct);
    }

    private static string Utc(long ms) => DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("O");

    public object Read(System.Collections.Specialized.NameValueCollection q)
    {
        int Number(string key, int fallback, int min, int max) =>
            q[key] == null ? fallback : int.TryParse(q[key], out var v) && v >= min && v <= max
                ? v : throw new ArgumentException(key);
        long Time(string key, long fallback) => q[key] == null ? fallback :
            DateTimeOffset.TryParse(q[key], System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.AssumeUniversal, out var t)
                ? t.ToUnixTimeMilliseconds() : throw new ArgumentException(key);

        var node = q["node"] ?? "all";
        var tasks = bool.Parse(q["include_tasks"] ?? "false");
        var limit = Number("limit",500,1,5000);
        var step = Number("step_seconds",0,0,31536000) * 1000L;
        if (q["minutes"] != null && (q["from"] != null || q["to"] != null))
            throw new ArgumentException("Use minutes or from/to");
        var end = Time("to",DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        var start = Time("from",end - Number("minutes",60,1,5256000)*60000L);
        using var c = Open();
        using var cmd = c.CreateCommand();
        long offset = 0;
        cmd.CommandText = "SELECT COALESCE(MAX(id),0) FROM resource_history";
        var high = Convert.ToInt64(cmd.ExecuteScalar());
        if (q["cursor"] is string token)
        {
            var parts = token.Split('.');
            if (parts.Length != 4 || !long.TryParse(parts[0],out start) || !long.TryParse(parts[1],out end)
                || !long.TryParse(parts[2],out high) || !long.TryParse(parts[3],out offset) || offset < 0)
                throw new ArgumentException("cursor");
        }
        if (start > end) throw new ArgumentException("from > to");
        var filter = node == "all" ? "1=1" : "node=@node";
        if (node != "all") Bind(cmd,"node",node);
        Bind(cmd,"lo",start);
        Bind(cmd,"hi",end);
        Bind(cmd,"high",high);
        cmd.CommandText = $"""
            SELECT node,MIN(ts),MAX(ts),SUM(CASE WHEN ts BETWEEN @lo AND @hi AND ok=0 THEN 1 ELSE 0 END)
            FROM resource_history WHERE {filter} AND id<=@high GROUP BY node ORDER BY node
            """;
        var coverage = new List<object>();
        using (var r = cmd.ExecuteReader())
            while (r.Read()) coverage.Add(new { node=r.GetString(0), earliest=Utc(r.GetInt64(1)),
                latest=Utc(r.GetInt64(2)), failures=r.GetInt64(3) });

        var where = $"{filter} AND ts BETWEEN @lo AND @hi AND id<=@high";
        // Rank IDs only. Fetch compressed payloads only for the requested page.
        var ids = step == 0 ? $"SELECT id,ts FROM resource_history WHERE {where}" : $"""
            SELECT id,ts FROM (SELECT id,ts,ROW_NUMBER() OVER
              (PARTITION BY node,(ts-@lo)/@step ORDER BY ok,ts,id) AS rn
              FROM resource_history WHERE {where}) ranked WHERE rn=1
            """;
        if (step > 0) Bind(cmd,"step",step);
        Bind(cmd,"take",limit+1);
        Bind(cmd,"skip",offset);
        cmd.CommandText = $"""
            SELECT h.ts,node,ok,latency_ms,error,cpu,ram,total,instances,processes,master{(tasks ? ",tasks" : "")}
            FROM ({ids} ORDER BY ts,id LIMIT @take OFFSET @skip) page
            JOIN resource_history h ON h.id=page.id ORDER BY h.ts,h.id
            """;
        var rows = new List<object>();
        string? next_cursor = null;
        int size = 0;
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            if (rows.Count == limit || size >= 4000000)
            {
                next_cursor = $"{start}.{end}.{high}.{offset+rows.Count}";
                break;
            }
            object? Value(int i) => reader.IsDBNull(i) ? null : reader.GetValue(i);
            var row = new Dictionary<string,object?> {
                ["utc"]=Utc(reader.GetInt64(0)), ["node"]=reader.GetString(1), ["ok"]=reader.GetInt32(2)==1,
                ["latency_ms"]=Value(3), ["error"]=Value(4), ["cpu_pct"]=Value(5), ["memory_mb"]=Value(6),
                ["total_memory_mb"]=Value(7), ["instances"]=Value(8), ["processes"]=Value(9), ["master_mb"]=Value(10)
            };
            if (tasks && Value(11) is byte[] data)
            {
                using var zip = new BrotliStream(new MemoryStream(data), CompressionMode.Decompress);
                row["tasks"] = JsonSerializer.Deserialize<JsonElement>(zip);
            }
            size += JsonSerializer.SerializeToUtf8Bytes(row).Length;
            rows.Add(row);
        }
        return new { rows, coverage, next_cursor };
    }
}
