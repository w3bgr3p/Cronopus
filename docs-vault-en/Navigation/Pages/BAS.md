# BAS XML control

Open **Tasker** and select the local machine or a saved Windows node. Choose **New → Settings → bas**, name the task and select the BrowserAutomationStudio XML file.

Open **Payload** to edit project resources. **From XML** reloads the fields. **Use XML default** clears a single override. Save the task and choose **Run** for a manual execution or set up **Schedule**. Follow the native report in **Output**. **Interrupt** cancels the process tree.

Existing BAS projects are imported with scheduling disabled when the Tasker database connects. Overrides are protected with Windows DPAPI under the current user.

Tasker runs a series in one BAS process. **Executions** sets the total number of attempts across all workers, including failures. **Threads** sets the BAS worker limit. **Back to back** keeps the engine running until the schedule ends or is paused or disabled. Each new timed series starts its own process. Tasker applies the limits to a private copy of a project with one standard execution section. The source XML stays unchanged.

Supported overrides: `FixedString`, `RandomString`, `FixedInteger` (with its declared range), `LinesFromFile` (path), and single-choice `Select`. Select values come from the XML's `Values`; saving a choice writes its native zero-based `Selected` index in the execution copy. Unknown resource names, undeclared options or unsupported resource types fail validation. Other resource types retain the original XML configuration.

A Select with exactly two `true`/`false` options appears as an On/Off switch. Click or press Space to toggle it. The form still saves the original BAS option strings, preserving native selection mapping; other choice lists remain dropdowns.

The form uses native `Description` captions, hints, defaults and integer bounds. It honors `Visible`, `Enabled`, `IsAdvanced`, multiline/nonempty settings and resource visibility conditions. Hidden implementation resources are omitted; visible native advanced inputs appear through **Advanced**. Native disabled fields and unsupported types stay read-only. Password/token/secret fields use masked inputs. **JSON overrides** is an optional editor synchronized with the form; `{}` means all defaults. Blank text is an explicit empty-string override, not a reset. Save commits the form before Run uses the saved values.

The source XML is never overwritten. The runtime receives a copy; relative `LinesFromFile` resource paths are resolved against the source XML directory. Direct `project_path()` calls in executable script code resolve to the original selected XML, allowing ancestor searches for project folders such as `Essentials` and `data`. Strings, comments and canvas metadata are preserved. Relative filesystem paths unrelated to `project_path()` still depend on BAS runtime path semantics; use absolute paths for external files.

## Engine and process lifecycle

The first run downloads the unprotected engine for the XML's `EngineVersion` over HTTPS and verifies its publisher-provided SHA-1 checksum. The archive and pristine engine are shared by version on that node. Per-project runtime folders isolate mutable settings; large executable binaries use NTFS hard links where supported, with copy fallback.

Each series prepares an isolated runtime from the shared engine and removes it after the process tree closes. Cronopus also clears leftover private engine folders at startup. Native output stays in the separate run directories. Runtime cloning preserves empty BAS service directories required by browser JavaScript.

The native engine executes `FastExecuteScript.exe --silent`. There is no published-script login, function name or Premium control API. The engine writes normal BAS logs, result files and `bas_reports` under the run's private log directory.

Cronopus owns its execution process tree through a Windows job object. Cancellation or dashboard shutdown closes that tree. Restarting Cronopus does not automatically resume interrupted XML executions.

## Results and network uncertainty

**Run** acknowledges submission. Tasker counts completed attempts from the native thread log and checks the totals against the final report. A mixed series retains both successes and failures. BAS records workers retired at the execution limit as failures tagged with a unique CronopusEnd marker. Tasker excludes these control events from the displayed report and counters. The raw files retain them. An exit without a report leaves the series unconfirmed.

Native output is limited to 30 run directories and 1 GiB per task. A run stops at 512 MiB of output.

## Verification

```powershell
rtk dotnet run --project tests/Bas.Integration/Bas.Integration.csproj
rtk dotnet run --project tests/Bas.Integration/Bas.Integration.csproj -- --live
```

The normal suite uses isolated storage and fake execution over real certificate-pinned HTTPS. Live verification executes the harmless XML smoke fixture in an actual BAS 31.1.0 engine and checks its native report and unchanged source. Set `CRONOPUS_BAS_TEST_ENGINE` to an existing test engine executable to avoid a fresh download.

For browser acceptance, start the suite with `--serve`, then run `rtk python tests/bas_browser.py <BAS_BROWSER_URL>`. The test server prints its actual URL, preferring port 39761.
