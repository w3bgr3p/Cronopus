# Changelog

## 1.3.1.5

- Tasker: view CPU and RAM history for selected machines. The same selection filters summary counts and the Results and Resources maps. Click Tasks to return to the overview.
- Tasker: edit schedules, threads and limits directly in Execution. Active instances now include single-thread tasks. Click Preview again to collapse upcoming runs.
- Tasker: changes to existing tasks in Execution, Settings and Payload save automatically when leaving the editor.

## 1.3.1.4

- Tasker: record local and remote resource usage, response times and failures. Configure sampling and retention under Config → Services and read history over HTTP or MCP.

## 1.3.1.3

- Tasker: toggle the server tree from the toolbar. Clear the task selection to see task counts, CPU and memory usage for each machine below the summary cards.

## 1.3.1.2

- Windows: the dashboard window now opens when Cronopus is started from another working folder. Previously the window stayed blank with **Unable to find the specified file**.

## 1.3.1.1

- BAS (Beta): a series now runs the requested number of **Executions** for projects with **OnApplicationStart**. Previously the startup pass used up one execution.

## 1.3.1.0

- Tasker: move BrowserAutomationStudio XML projects into Tasker as the **bas** executor. Existing BAS projects are imported with scheduling disabled. Edit resources in **Payload**, run projects locally or on saved Windows nodes, and follow native logs and reports in **Output**.
- BAS (Beta): run a series in one engine process. **Executions** counts successes and failures together, **Threads** sets the worker limit, and **Back to back** keeps the engine running until the schedule stops. Tasker updates counters as attempts finish and leaves the source XML unchanged.
- BAS (Beta): reuse cached engine files across projects, remove private runtime folders after each series, and clean up abandoned runtimes at startup.
- Tasker Schedule: accept fractional minutes in **With a pause** and show sub-minute launch times in **Preview**. Enter **0.5** for 30 seconds. Existing schedules keep their values in minutes.
- Tasker: restore executor icons beside task names in local and remote task trees.
- Windows: open the existing dashboard when Cronopus is launched again from the same folder to prevent a second scheduler from starting.
- MCP: support **bas** when creating and updating Tasker tasks.
- Documentation: update the English and Russian BAS and Tasker guides for the new executor and execution settings.

## 1.3.0.1

- Tasker: add **Show servers in task tree** next to **Tasker grouping depth** in Config. Browse and search local and remote tasks in one panel, click anywhere on a server heading to expand or collapse it, and select a task to work on its server. Unreachable servers are marked **Offline**.
- Tasker Schedule: **Is Active** responds to clicks on both the switch and its status text. Runtime refreshes preserve the control during a click and leave unsaved edits in place until **Save**.
- Remote Tasker Output: streaming updates preserve text selection. Turning off **Auto-scroll** freezes the displayed log and buffers incoming lines until Auto-scroll resumes.
- Windows diagnostics: ship a read-only PowerShell collector for Cronopus crash events, process and memory details, and existing dump metadata. The collector writes a local report.
- Documentation: align the English and Russian BAS, Config, MCP, Remote Tasker, and Tasker guides, and document the new server tree option.
- BAS (Beta): manage and run BrowserAutomationStudio XML projects locally or on saved Windows nodes. Edit supported resources, prepare engines, inspect native logs and reports, and stop owned process trees. The Beta designation applies to the BAS module.
- Config: optionally start Cronopus with Windows for the current user.
- MCP and Bridge: inspect SHA-256, file size, and UTC modification time in read-only batches of up to 64 relative paths. Results report missing files and errors individually.
- Tasker: sort running tasks and active schedules before inactive tasks within each group.

## 1.2.0.0 Beta

The Beta designation applies only to the new BrowserAutomationStudio (BAS) module. BAS is still in development, is not fully tested or feature-complete, and may contain bugs. All other Cronopus modules retain their stable, fully operational status.

- BAS (Beta): add a dedicated page to manage and run saved BrowserAutomationStudio XML projects locally or on saved remote Windows nodes, without Premium, cloud publication or manual compilation.
- BAS (Beta): edit supported XML resources, prepare versioned engines, inspect native reports and logs, stop owned process trees, and release or delete saved projects without changing source XML.
- Config: add an optional Start with Windows setting for the current user, applied when configuration is saved.
- MCP and Bridge: add read-only SHA-256, size and UTC modification-time inspection for batches of up to 64 relative files, with explicit missing/error statuses and remote capability checks.
- Tasker: sort running tasks and active, unheld schedules before inactive tasks within each group.
- Documentation: add the BAS usage and lifecycle guide and document the MCP file-hash tool.

## 1.1.3.2

- Tasker: use segmented controls for schedule mode, frequency, start, repeat and finish options; distinguish enabling a schedule from running a task.
- Traffic: show the journal tab only for XML tasks and return to Execution when switching to an unsupported executor.
- Scheduler: clear stale Running status for disabled tasks during startup without restarting them.
- Remote Tasker: sort saved connections alphabetically in the node selector.
- Interface: align ZP7 styling with Tasker and use shared SVG actions throughout Config and Remote Tasker, including loading states and tooltips.
- Documentation: expand the external Tasker HTTP API reference with request fields, revision handling, payload operations and task-copy examples.

## 1.1.3.1

First release under the Cronopus name, following z3nDash 1.1.3.

- Branding: rename the application, executable, solution, assemblies and namespaces to Cronopus; replace the application icon and update page titles, setup, documentation and release announcements.
- Migration: import an existing z3nDash installation into a separate Cronopus directory on installation or first dashboard startup. Copy missing user files and saved Remote Tasker state, back up SQLite databases including committed WAL data, and relocate configured paths within the old installation. Keep the source installation intact and accept configuration property names regardless of case.
- Tasker overview: replace the summary table with interactive task maps for results and resources. Size blocks by failed/successful attempts, failure/success rate, current status, RAM or CPU; show zero and unavailable measurements separately. Retain focus and collapsed state during refreshes.
- Tasker and ZP7: share compact SVG action buttons with tooltips, accessible names, keyboard focus and dependency-installation progress. Group related actions and display the bulk-selection count separately.
- Tasker: simplify dependency actions to package editing and npm/pip installation, retain npm script selection, and reject stale asynchronous script responses after task changes. The old config.py/config.json toolbar shortcuts are removed.
- Resources: avoid the machine-wide process-tree query when no external task roots are running, while continuing to sample machine CPU and RAM.
- Process lifetime: protect newly launched external Tasker processes with a Windows Job Object so their trees terminate when the dashboard exits. Stop scheduling during shutdown and dispose the scheduler on tray exit.
- Maintenance: bundle a standalone orphan-process cleanup utility with preview by default, exact Python-script matching, an optional parent-PID filter and explicit --apply termination.
- Remote transfers: retain exception details, HRESULT and applicable native error codes for upload/transfer failures.
- Integrations: rename the Python SDK, injected environment variables, MCP discovery identity/resources and bridge-state override to Cronopus; update the associated harnesses and English/Russian documentation.
- Updates: use the renamed GitHub repository, Cronopus portable assets and executable for subsequent automatic updates.

### Upgrading from z3nDash

- Download and install Cronopus manually for this transition: the z3nDash 1.1.3 updater expects the old asset and executable names. Close the old dashboard before starting Cronopus to avoid running two schedulers. Keep the old installation until the imported setup has been reviewed.
- Install into a separate directory. Discovery checks registered z3nDash installations, the default LocalAppData directory and a sibling z3nDash directory; a portable installation elsewhere needs its data moved manually. Import skips an existing destination configuration or completed-import marker.
- Change Python imports from `z3ndash` to `cronopus`; change direct `Z3NDASH_*` script environment references to `CRONOPUS_*`. Update scripts that explicitly reference the `z3nDash` C# namespace or assembly.
- Point MCP clients at `Cronopus.exe --mcp`; resource URIs now start with `cronopus://`. Replace custom `Z3NDASH_BRIDGE_STATE_DIR` overrides with `CRONOPUS_BRIDGE_STATE_DIR`.
- On Remote Tasker servers, open/update the firewall rule for Cronopus: the new executable has its own rule identity. Previously exported connection codes use the old product marker; export a new code from Cronopus when adding a connection.

### Downloads

- `Cronopus_Setup_1.1.3.1.exe`: Windows x64 installer.
- `Cronopus_1.1.3.1_portable.zip`: self-contained Windows x64 build; no separate .NET installation required.
