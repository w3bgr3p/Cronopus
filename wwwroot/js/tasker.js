// tasker.js

// Safe wrappers for PageState (may not exist in standalone mode)
var _PS = {
    save: function(obj) { if (typeof PageState !== 'undefined') PageState.save(obj); },
    load: function()    { return (typeof PageState !== 'undefined') ? PageState.load() : {}; },
};

// Потолок одного залпа по кнопке Run. Тот же, что у SchedulerService.MaxManualBurst:
// сервер всё равно проверит, здесь — чтобы поле не давало ввести заведомо отказное.
var MAX_BURST = 10000;

var schedules  = [];
var selectedId = null;          // задача, которую показывает форма
var selectedIds = new Set();    // всё выделенное в списке, включая selectedId
var _selAnchor = null;          // откуда считать диапазон по Shift+клику
var _formBaseline = {};         // поля формы в том виде, как их отрисовали, — от них считается «изменено»
var activeTab  = 'execution';
var outputPoll = null;
var formDirty  = false;
var taskDraft = null;

// Keep editable values separate from the periodically refreshed server list.
function captureTaskDraft() {
    if (!selectedId) return;
    var base = taskDraft || schedules.find(function(s) { return s.id === selectedId; }) || {};
    taskDraft = Object.assign({}, base, collectScheduleFields(base));
}

function markTaskDirty() {
    formDirty = true;
    captureTaskDraft();
}

var _httpPoll  = null;
var _sseOutput = null;
var _livePoll  = null;   // опрос живых инстансов задачи: он и решает, гореть ли LIVE
var _liveId    = '';     // задача, за которой сейчас следит _livePoll

var curProject = '';
var curTaskId  = '';
var curRunId   = '';

// ── Config modal state ────────────────────────────────────────────────────────

var _cmEditor     = null;
var _cmFilePath   = '';
var _cmScheduleId = '';

function _isJs(executor)     { return executor === 'node' || executor === 'ts-node' || executor === 'npm'; }
function _isPy(executor)     { return executor === 'python'; }
function _needsConfig(executor) { return _isJs(executor) || _isPy(executor); }

// ── Status helpers ────────────────────────────────────────────────────────────

function getTaskStatus(s) {
    if (s.status === 'running') return 'running';
    if (scheduleHeld(s)) return 'paused';
    var neverRan = !s.runs_total || parseInt(s.runs_total) === 0;
    if (neverRan) return 'newbie';
    var hasSchedule = (s.schedule_mode || 'off') !== 'off';
    var isPaused = s.enabled === 'false';
    if (hasSchedule) return isPaused ? 'paused' : 'planned';
    var isFail = s.status === 'error' || (s.last_exit && s.last_exit !== '0');
    return isFail ? 'fail' : 'done';
}

function scheduleHeld(s) {
    return s.schedule_paused === 'true' || Date.parse(s.deferred_until || '') > Date.now();
}

function escHtml(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── SSE ───────────────────────────────────────────────────────────────────────

function closeSse() {
    if (_httpPoll)  { clearInterval(_httpPoll); _httpPoll = null; }
}

function closeSseOutput() {
    if (_sseOutput) { _sseOutput.close(); _sseOutput = null; }
    _dropOutputQueue();
    stopLiveWatch();
}

function startSse() {
    closeSse();
    if (!curTaskId) return;
    _httpPoll = setInterval(loadHttp, 3000);
}

// ── Icons ─────────────────────────────────────────────────────────────────────

// ── Init ──────────────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', function() {
    loadTaskerGrouping();
    loadList(true).catch(function(e) {
        document.getElementById('listScroll').innerHTML =
            '<div style="padding:12px;color:red">Error: ' + e.message + '</div>';
    });
    initResizer();
    initHResizer();
    restoreLayout();
    document.getElementById('detailBody').addEventListener('input', markTaskDirty);
    document.getElementById('detailBody').addEventListener('change', markTaskDirty);
    installTaskAutosave();
    document.getElementById('detailBody').addEventListener('click', function(e) {
        if (e.target.closest('.wd-btn')) markTaskDirty();
    });
    document.addEventListener('keydown', onListKeyDown);
});

window.addEventListener('focus', loadTaskerGrouping);

// Delete removes the selected task, but only when the key is not meant for
// something else: a field being typed into, or a dialog/modal on top.
function onListKeyDown(e) {
    if (e.key !== 'Delete' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
    var t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (document.querySelector('#dialogOverlay.open, .cm-modal-overlay.open, .br-connection-overlay, .br-file-overlay')) return;
    if (!selectedId || selectedId === '__new__') return;
    var ids = _selectedList().map(function(s) { return s.id; });
    if (!ids.length) return;
    e.preventDefault();
    deleteSchedules(ids);
}

// ── Load list ─────────────────────────────────────────────────────────────────

function taskerFetch(url, options) { return window.TaskerBridge ? window.TaskerBridge.fetch(url, options) : fetch(url, options); }
function resetTaskerNode() {
    resetPayloadEditor();
    _scheduleAction = null;
    _renderScheduleAction();
    _resources=null;_instCache={};_commandCache=Object.create(null);_selAnchor=null;curProject='';curTaskId='';curRunId='';_outputTaskId=null;
    loadedTaskServer = undefined;
    if (!showServerTree) { collapsedGroups.clear(); _groupsInitialized=false; }
    _dropOutputQueue();_resetRuns();_setLive(false);
    if(_liveSoon){clearTimeout(_liveSoon);_liveSoon=null;}
    _cmFilePath='';_cmScheduleId='';
    ['bottomPanels','hResizer'].forEach(function(id){var el=document.getElementById(id);if(el)el.style.display='none';});
    ['cmOverlay','killPickOverlay'].forEach(function(id){var el=document.getElementById(id);if(el)el.classList.remove('open');});
    var output=_getOutputBox();if(output)output.textContent='';
    var search=document.getElementById('searchInput');if(search&&!showServerTree)search.value='';
    renderList();updateHeaderStats();
    if (!selectedId && document.getElementById('taskOverview')) renderGlobalStats();
}
async function loadList(restoreSelection) {
    var context = _taskerContext();
    var res = await taskerFetch('/tasker/list');
    if (!res.ok) throw new Error('/tasker/list HTTP ' + res.status);
    var nextSchedules = await res.json();
    if (!_taskerCurrent(context)) return;
    var before = schedules.find(function(s) { return s.id === selectedId; });
    // Кнопки шапки зависят от всех выделенных, а не только от основной задачи.
    var beforeSel = selectedId ? JSON.stringify(_selectedList()) : '';
    schedules = nextSchedules;
    loadedTaskServer = context && context.nodeId || '';
    selectedIds.forEach(function(id) {
        if (!schedules.some(function(s) { return s.id === id; })) selectedIds.delete(id);
    });
    updateHeaderStats();
    renderList();
    if (selectedId && !formDirty) {
        var still = schedules.find(function(s) { return s.id === selectedId; });
        if (still && JSON.stringify(still) !== JSON.stringify(before)) {
            if (before && (still._revision !== before._revision || still.executor !== before.executor ||
                still.script_path !== before.script_path)) {
                taskDraft = null;
                resetPayloadEditor();
            }
            renderDetailActions(still);
            if (activeTab !== 'output') renderDetail(still);
        } else if (still && JSON.stringify(_selectedList()) !== beforeSel) {
            renderDetailActions(still);
        }
    } else if (!selectedId) {
        var saved = window.TaskerBridge && window.TaskerBridge.remote() ? window.TaskerBridge.lastSelected() : _PS.load().selectedId;
        if (saved && (restoreSelection === true || (!showServerTree && restoreSelection !== false))) {
            var s = schedules.find(function(x) { return x.id === saved; });
            if (s) { selectRow(s.id); return; }
        }
        renderGlobalStats();
    }
}

function updateHeaderStats() {
    document.getElementById('headerStats').innerHTML = machineStatsHtml(schedules, _resources);
    renderMachineStats();
}

function machineStatsHtml(items, res) {
    var total   = items.length;
    var running = items.filter(function(s) { return s.status === 'running'; }).length;
    var errors  = items.filter(function(s) { return getTaskStatus(s) === 'fail'; }).length;
    // Не «сколько задач включено», а «сколько работает по расписанию»:
    // у задачи без расписания включённости нет.
    var enabled = items.filter(function(s) {
        return (s.schedule_mode || 'off') !== 'off' && s.enabled !== 'false';
    }).length;
    var machine = res && res.Machine;
    var machineCpu = machine && Number.isFinite(machine.CpuPct) && machine.CpuPct >= 0 ? machine.CpuPct.toFixed(1) + '%' : '—';
    var machineRam = machine && machine.TotalMemoryMB > 0 ? fmtMB(machine.MemoryMB) + ' / ' + fmtMB(machine.TotalMemoryMB) : '—';
    return (
        '<div class="stat-item">Tasks: <span class="stat-val">' + total + '</span></div>' +
        '<div class="stat-item">Running: <span class="stat-val stat-running">' + running + '</span></div>' +
        '<div class="stat-item">Scheduled: <span class="stat-val">' + enabled + '</span></div>' +
        (errors ? '<div class="stat-item">Errors: <span class="stat-val stat-error">' + errors + '</span></div>' : '') +
        '<div class="stat-item" title="Total usage of the selected machine: all processes and the operating system. CPU is averaged between resource samples; — means unavailable or warming up.">Machine CPU: <span class="stat-val' + (machine && machine.CpuPct >= 90 ? ' stat-error' : '') + '">' + machineCpu + '</span> RAM: <span class="stat-val">' + machineRam + '</span></div>' +
        (res && res.Instances > 0
            ? '<div class="stat-item" title="Memory of all running task processes (with child processes), without Cronopus itself ('
                + fmtMB(res.MasterMB) + ')' + (res.InProcessRuns ? '; ' + Number(res.InProcessRuns) + ' in-process run(s) not counted' : '') + '">'
                + 'Tasker RAM: <span class="stat-val">' + fmtMB(res.MemoryMB) + '</span>'
                + (Number.isFinite(res.CpuPct) && res.CpuPct >= 0 ? ' CPU: <span class="stat-val">' + res.CpuPct.toFixed(1) + '%</span>' : '')
                + ' <span style="opacity:.6">' + Number(res.Instances) + ' inst · ' + Number(res.Processes) + ' proc</span></div>'
            : ''));
}

// ── Resource usage ────────────────────────────────────────────────────────────

var _resources = null;

function fmtCpu(p) { return p >= 0 ? p.toFixed(1) + '% CPU' : ''; }

function fmtMB(mb) {
    mb = Number(mb) || 0;
    return mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : mb + ' MB';
}

/// Память задачи — по дереву процессов всех её инстансов, не по одному python.
function taskMemText(id) {
    var t = _resources && _resources.Tasks && _resources.Tasks[id];
    if (!t) return '';
    if (!t.Processes) return t.Instances + ' inst (in-process)';
    return fmtMB(t.MemoryMB) + (t.CpuPct >= 0 ? ' · ' + fmtCpu(t.CpuPct) : '')
        + ' · ' + t.Instances + ' inst · ' + t.Processes + ' proc';
}

function loadResources() {
    var context = _taskerContext();
    taskerFetch('/tasker/resources')
        .then(function(r) { if (r.ok === false) throw new Error('Resources unavailable'); return r.json(); })
        .then(function(d) {
            if (!_taskerCurrent(context)) return;
            _resources = d;
            updateHeaderStats();
            document.querySelectorAll('[data-mem]').forEach(function(el) {
                var t = _resources.Tasks && _resources.Tasks[el.dataset.mem];
                el.textContent = t && t.Processes ? ' · ' + fmtMB(t.MemoryMB) + (t.CpuPct >= 0 ? ' · ' + t.CpuPct.toFixed(1) + '%' : '') : '';
            });
            var tot = document.getElementById('procTotalMem');
            if (tot) tot.textContent = taskMemText(selectedId) || '—';
            updateInstanceResources(selectedId);
            if (!selectedId && document.getElementById('taskOverview')) updateTaskOverview();
        }).catch(function() { if (_taskerCurrent(context)) {
            _resources = null; updateHeaderStats();
            if (!selectedId && document.getElementById('taskOverview')) updateTaskOverview();
        } });
}

function updateInstanceResources(id, fallback) {
    if (id !== selectedId || activeTab !== 'execution') return;
    var details = _resources && _resources.InstanceDetails;
    var list = details && details[id];
    if (!list?.length && Array.isArray(fallback)) list = fallback.map(function(r) {
        return { RunId: r.runId, Pid: Number(r.pid), UptimeSec: Number(r.uptimeSec), MemoryMB: Number(r.memoryMB),
            Processes: r.processes, InProcess: String(r.inProcess) === 'true' };
    });
    if (!list && details) list = [];
    if (!list) return;
    list = list.slice().sort(function(a, b) { return b.UptimeSec - a.UptimeSec; });
    var mem = document.getElementById('procMem');
    if (mem) mem.textContent = list.length === 1
        ? (list[0].InProcess ? 'in-process (shared Cronopus memory)' : fmtMB(list[0].MemoryMB)) : '—';
    var el = document.getElementById('instancesList');
    if (!el) return;
    var count = document.getElementById('instancesCount');
    var cnt = list.length ? String(list.length) : '';
    if (count) count.textContent = cnt;
    var html = !list.length ? '(none)' : list.map(function(inst) {
        var usage = inst.InProcess ? 'in-process (shared Cronopus memory)'
            : fmtMB(inst.MemoryMB) + ' · ' + (inst.Processes == null ? '—' : inst.Processes) + ' proc';
        return '<div class="inst-row">'
            + '<span class="inst-id">' + escHtml(inst.RunId) + '</span>'
            + '<span class="inst-meta" title="Instance with all child processes">' + (inst.Pid > 0 ? 'PID ' + Number(inst.Pid) + ' · ' : '') + inst.UptimeSec + 's · ' + usage + '</span>'
            + '<button class="btn stop sm" title="Kill this instance" onclick="killOneInstance(\'' + escHtml(id) + '\',\'' + escHtml(inst.RunId) + '\')">✕</button>'
            + '</div>';
    }).join('');
    _instCache[id] = { html: html, count: cnt };
    if (el.innerHTML !== html) el.innerHTML = html;
}

// ── List rendering ────────────────────────────────────────────────────────────

var collapsedGroups    = new Set();
var _groupsInitialized = false;
var taskGroupDepth = 1;
var showServerTree = false;
var loadedTaskServer;
var serverSnapshots = new Map();
var hiddenOverviewNodes = new Set();

function overviewSources() {
    if (!window.TaskerBridge?.connections) return [{id:'',name:'',items:schedules,resources:_resources}];
    const active = window.TaskerBridge.context().nodeId || '';
    return taskerServers().filter(s => !hiddenOverviewNodes.has(s.id)).map(server => {
        const current = server.id === active && loadedTaskServer === active;
        const state = serverSnapshots.get(server.id);
        return {
            id: server.id, name: server.name.split(' (')[0],
            items: current ? schedules : state?.error ? [] : state?.items || [],
            resources: current ? _resources : state?.resources,
            status: current ? '' : state?.error ? 'offline' : !state?.items ? 'loading' : ''
        };
    });
}

function overviewSelectionChanged() {
    renderGlobalStats();
    refreshServerTree();
    refreshMachineStats();
}
var collapsedServers = new Set();
var initializedServerGroups = new Set();

function taskerServers() {
    return [{ id: '', name: 'Local' }].concat(window.TaskerBridge.connections().sort(function(a, b) {
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    }));
}

function renderMachineStats() {
    var panel = document.getElementById('machineStats');
    if (!panel) return;
    panel.innerHTML = showServerTree ? taskerServers().map(function(server) {
        var state = serverSnapshots.get(server.id);
        var active = server.id === (window.TaskerBridge.context().nodeId || '');
        var stats = !state ? 'Loading...' : state.error ? '<span class="stat-error">Offline</span>'
            : !state.items ? 'Loading...' : machineStatsHtml(state.items, active ? _resources : state.resources);
        return '<div class="machine-row"><strong>' + escHtml(server.name)
            + '</strong><div class="header-stats">' + stats + '</div></div>';
    }).join('') : '';
}

function refreshMachineStats() {
    if (document.hidden || !document.getElementById('machineStats')) return;
    taskerServers().forEach(async function(server) {
        if (!showServerTree && (hiddenOverviewNodes.has(server.id) || taskOverviewMode !== 'resources')) return;
        var state = serverSnapshots.get(server.id);
        if (!state || state.reading || state.error || server.id === (window.TaskerBridge.context().nodeId || '')) return;
        state.reading = true;
        try {
            state.resources = await window.TaskerBridge.nodeResources(server.id);
        } catch {
            state.resources = null;
        } finally {
            state.reading = false;
            if (serverSnapshots.get(server.id) === state) {
                renderMachineStats();
                if (taskOverviewMode === 'resources' && !hiddenOverviewNodes.has(server.id)) updateTaskOverview();
            }
        }
    });
}

function refreshServerTree() {
    if (!showServerTree && !document.getElementById('taskOverview')) return;
    taskerServers().forEach(async function(server) {
        if (!showServerTree && (hiddenOverviewNodes.has(server.id) ||
            server.id === (window.TaskerBridge.context().nodeId || ''))) return;
        var state = serverSnapshots.get(server.id);
        if (!state) {
            state = { items: null, error: '', pending: false };
            serverSnapshots.set(server.id, state);
        }
        if (state.pending) return;
        state.pending = true;
        var changed = false;
        try {
            var items = await window.TaskerBridge.listTasks(server.id);
            changed = !!state.error || JSON.stringify(items) !== JSON.stringify(state.items);
            state.items = items;
            state.error = '';
        } catch (e) {
            var error = e.message || 'Connection failed';
            changed = error !== state.error;
            state.error = error;
        } finally {
            state.pending = false;
            if (changed && showServerTree && serverSnapshots.get(server.id) === state) { renderList(); renderMachineStats(); }
            if (changed && !selectedId && document.getElementById('taskOverview') &&
                serverSnapshots.get(server.id) === state && !hiddenOverviewNodes.has(server.id)) renderGlobalStats();
        }
    });
}

window.addEventListener('bridge-connections-changed', function() {
    if (!showServerTree) return;
    refreshServerTree();
    refreshMachineStats();
    renderMachineStats();
    renderList();
});

var treeVersion = 0;
var savingTree = false;
async function toggleServerTree(button) {
    button.disabled = true;
    var next = !showServerTree;
    savingTree = true;
    treeVersion++;
    try {
        var response = await fetch('/config/ui', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ taskerShowServerTree: next })
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        applyGrouping(taskGroupDepth, next);
    } catch (e) {
        Dialog.error('Cannot change tree view: ' + e.message);
    } finally {
        savingTree = false;
        button.disabled = false;
    }
}

function applyGrouping(depth, nextTree) {
    if (depth === taskGroupDepth && nextTree === showServerTree) return;
    taskGroupDepth = depth;
    collapsedGroups.clear();
    initializedServerGroups.clear();
    _groupsInitialized = false;
    if (nextTree !== showServerTree) {
        showServerTree = nextTree;
        document.getElementById('serverTreeToggle').setAttribute('aria-pressed', String(nextTree));
        document.body.classList.toggle('tasker-server-tree', showServerTree);
    }
    if (showServerTree) refreshServerTree();
    else if (!document.getElementById('taskOverview')) serverSnapshots.clear();
    renderList();
    renderMachineStats();
    refreshMachineStats();
}

async function loadTaskerGrouping() {
    var version = treeVersion;
    if (savingTree) return;
    try {
        var res = await fetch('/config/ui');
        if (!res.ok) return;
        var state = await res.json();
        var depth = state.taskerGroupDepth;
        if (!Number.isSafeInteger(depth) || depth < 0) depth = 1;
        var nextTree = state.taskerShowServerTree === true && !!window.TaskerBridge;
        if (version === treeVersion) applyGrouping(depth, nextTree);
    } catch (e) { console.warn('Tasker interface settings:', e); }
}

function toggleTaskerServer(button) {
    var id = button.dataset.server;
    toggleGroup(id, collapsedServers);
    var replacement = Array.from(document.querySelectorAll('#listScroll .tasker-server')).find(function(item) {
        return item.dataset.server === id;
    });
    if (replacement) replacement.focus();
}

async function onServerTaskClick(e, row, toggleStatus) {
    var id = row.dataset.id;
    var bridge = window.TaskerBridge;
    var switched = row.dataset.server !== (bridge.context().nodeId || '');
    if (switched && !(await bridge.switchNode(row.dataset.server, id))) return;
    var task = schedules.find(function(item) { return item.id === id; });
    if (!task) return;
    if (toggleStatus) await toggleEnabled(id, task.enabled);
    else if (switched) await selectRow(id);
    else onRowClick(e, id);
}

function toggleGroup(grp, groups) {
    groups = groups || collapsedGroups;
    if (groups.has(grp)) groups.delete(grp);
    else groups.add(grp);
    renderList();
}

/// Подпись расписания в списке. Для ZP-режима разворачивается коротко:
/// сырой JSON в строке списка читать невозможно.
function triggerLabel(s) {
    var mode = s.schedule_mode || 'off';
    if (mode === 'cron') return (s.cron || '').trim() || 'cron';
    if (mode !== 'zp')   return 'on demand';

    try {
        var z    = JSON.parse(s.schedule_json || '{}');
        var how  = { once: 'once', daily: 'daily', weekly: 'weekly', monthly: 'monthly' }[z.how] || 'zp';
        var rep  = z.repeat || {};
        if (z.how === 'once') return 'once';
        if (rep.mode === 'pause' || rep.mode === 'regular') return how + ' / ' + (rep.min || 0) + 'm';
        if (rep.mode === 'back_to_back') return how + ' / nonstop';
        if (rep.mode === 'spread')       return how + ' / spread';
        return how;
    } catch (e) { return 'zp'; }
}

function getGroupName(name, level) {
    if (!name) return '';
    var start = 0, dot;
    for (var i = 0; i <= (level || 0); i++) {
        dot = name.indexOf('.', start);
        if (dot <= start) return '';
        start = dot + 1;
    }
    return name.substring(0, dot);
}

function buildTaskTree(items, level, serverId) {
    var groups = new Map(), rows = [];
    items.forEach(function(s) {
        var path = level < taskGroupDepth ? getGroupName(s.name, level) : '';
        if (!path) { rows.push(s); return; }
        if (!groups.has(path)) groups.set(path, []);
        groups.get(path).push(s);
    });
    var nodes = [];
    Array.from(groups.keys()).sort().forEach(function(path) {
        var tasks = groups.get(path);
        if (tasks.length < 2) { rows.push(tasks[0]); return; }
        var key = serverId === undefined ? path : JSON.stringify([serverId, path]);
        if (serverId === undefined ? !_groupsInitialized : !initializedServerGroups.has(serverId))
            collapsedGroups.add(key);
        nodes.push({ path: path, key: key, depth: level, count: tasks.length,
            running: tasks.filter(function(s) { return s.status === 'running'; }).length,
            children: buildTaskTree(tasks, level + 1, serverId) });
    });
    rows.sort(function(a, b) {
        var activeA = a.status === 'running' || ((a.schedule_mode || 'off') !== 'off' && a.enabled !== 'false' && !scheduleHeld(a));
        var activeB = b.status === 'running' || ((b.schedule_mode || 'off') !== 'off' && b.enabled !== 'false' && !scheduleHeld(b));
        if (activeA !== activeB) return activeA ? -1 : 1;
        return (a.name || '').localeCompare(b.name || '', undefined, { sensitivity: 'base' });
    });
    rows.forEach(function(s) { nodes.push({ task: s, depth: level }); });
    return nodes;
}

function renderList() {
    var q  = document.getElementById('searchInput').value.toLowerCase();
    var el = document.getElementById('listScroll');
    function matches(s) {
        return !q || (s.name && s.name.toLowerCase().indexOf(q) >= 0) ||
               (s.script_path && s.script_path.toLowerCase().indexOf(q) >= 0);
    }
    var count = 0;
    var html;
    if (showServerTree) {
        var activeServer = window.TaskerBridge.context().nodeId || '';
        html = taskerServers().map(function(server) {
            var state = serverSnapshots.get(server.id);
            var active = server.id === activeServer;
            var items = active && loadedTaskServer === server.id ? schedules : (state && state.items) || [];
            var filtered = items.filter(matches);
            count += filtered.length;
            if (q && items.length && !filtered.length) return '';
            return renderServerBranch(server, state, filtered, active, !!q);
        }).join('');
    } else {
        var filtered = schedules.filter(matches);
        count = filtered.length;
        html = renderTaskRows(filtered);
    }
    var countEl = document.getElementById('listCount');
    if (countEl) countEl.textContent = count;
    html = html || '<div class="empty-state">No results</div>';
    if (el._renderedTasks !== html) {
        el.innerHTML = html;
        el._renderedTasks = html;
    }
}

function renderServerBranch(server, state, tasks, active, search) {
    var collapsed = collapsedServers.has(server.id);
    var error = state && state.error;
    var label = error ? 'Offline' : !state || !state.items ? 'Loading…' : '';
    var id = escHtml(server.id), name = escHtml(server.name);
    var emptyAction = !search && !active && !tasks.length && state && state.items && !error
        ? '<div class="tasker-server-empty" onclick="event.stopPropagation()">'
          + '<button type="button" class="btn sm" data-server="' + id + '" aria-label="Select ' + name + '"'
          + ' onclick="TaskerBridge.switchNode(this.dataset.server)">Select server</button></div>'
        : '';
    return '<button type="button" class="group-header tasker-server' + (active ? ' current' : '') + '"'
        + ' data-server="' + id + '" aria-label="' + name + '" aria-expanded="' + !collapsed + '" aria-current="' + active + '"'
        + ' onclick="event.stopPropagation();toggleTaskerServer(this)">'
        + '<span class="group-dot"></span>'
        + '<span class="group-name">' + name + '</span>'
        + (label ? '<span class="tasker-server-status" title="' + escHtml(error || '') + '">' + label + '</span>' : '')
        + '<span class="group-count">' + tasks.length + '</span>'
        + '<span class="group-chevron' + (collapsed ? ' collapsed' : '') + '">&#9660;</span></button>'
        + (collapsed ? '' : renderTaskRows(tasks, server.id, active) + emptyAction);
}

// Isolate SVG gradient IDs across repeated icons in local and remote rows.
const taskIconSources = new Map();
function taskExecutorIcon(executor) {
    const key = String(executor || '').toLowerCase();
    const label = escHtml(key || 'Unknown executor');
    let icon;
    if (key === 'bas' || key === 'xml') {
        icon = window.ICONS?.[key];
    } else if (key === 'bat') {
        icon = '<svg viewBox="0 0 16 16" fill="none" stroke="var(--bg)" stroke-width="1.5"><path d="M3 4h10M3 8h10M3 12h6"/></svg>';
    } else if (key === 'cmd') {
        icon = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="1" y="2" width="14" height="12" rx="1"/><path d="m4 5 3 3-3 3m4 0h4"/></svg>';
    } else if (key === 'npm') {
        icon = '<svg viewBox="0 0 16 16" fill="var(--red)"><path fill-rule="evenodd" d="M1 1h14v14H1zM4 4v9h4V6h2v7h2V4z"/></svg>';
    } else if (Object.hasOwn(window.EXEC_ICONS || {}, key)) {
        if (!taskIconSources.has(key)) {
            const svg = window.EXEC_ICONS[key].replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
            taskIconSources.set(key, 'data:image/svg+xml,' + encodeURIComponent(svg));
        }
        icon = '<img alt="" src="' + taskIconSources.get(key) + '">';
    }
    return '<span class="row-executor" role="img" aria-label="' + label + '" title="' + label + '">'
        + (icon || '?') + '</span>';
}

function renderTaskRows(filtered, serverId, active) {
    var inServerTree = serverId !== undefined;
    var tree = buildTaskTree(filtered, 0, serverId), entries = [];
    if (filtered.length) {
        if (inServerTree) initializedServerGroups.add(serverId);
        else _groupsInitialized = true;
    }
    function visit(nodes, parent) {
        nodes.forEach(function(node) {
            node.parent = parent;
            entries.push(node);
            if (node.children && !collapsedGroups.has(node.key)) visit(node.children, node.path);
        });
    }
    visit(tree, '');
    var html = '';
    entries.forEach(function(node) {
        var s = node.task;
        var showGrp = !!node.parent;
        var depth = node.depth + (inServerTree ? 1 : 0);
        var shortName = s && showGrp && s.name.length > node.parent.length + 1
            ? s.name.substring(node.parent.length + 1) : s && s.name;
        if (node.children) {
            var grp = node.path;
            var grpRunning = node.running;
            var dots = grpRunning > 0
                ? Array(grpRunning).fill('<span style="display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--green);margin-right:2px"></span>').join('')
                : '';
            var isCollapsed = collapsedGroups.has(node.key);
            html += '<div class="group-header" style="--group-depth:' + depth + '"'
                + ' data-group="' + escHtml(node.key) + '" onclick="event.stopPropagation();toggleGroup(this.dataset.group)">'
                + '<span class="group-dot"></span>'
                + '<span class="group-name">' + escHtml(showGrp ? grp.substring(node.parent.length + 1) : grp) + '</span>'
                + (dots ? '<span>' + dots + '</span>' : '')
                + '<span class="group-count">' + node.count + '</span>'
                + '<span class="group-chevron' + (isCollapsed ? ' collapsed' : '') + '">&#9660;</span>'
                + '</div>';
            return;
        }

        var status    = getTaskStatus(s);
        // Включённость — свойство расписания. У задачи «по требованию» её нет:
        // ни гасить строку, ни предлагать переключатель смысла не имеет.
        var scheduled = (s.schedule_mode || 'off') !== 'off';
        var disabled  = scheduled && s.enabled === 'false';
        var total    = parseInt(s.runs_total)   || 0;
        var done     = parseInt(s.runs_success) || 0;
        var trigger  = triggerLabel(s);
        var lastRun  = s.last_run ? s.last_run.slice(5, 16) : '';

        var currentNode = !inServerTree || active;
        html += '<div class="schedule-row'
            + (showGrp || inServerTree ? ' group-child' : '')
            + (!currentNode ? '' : s.id === selectedId ? ' active' : (selectedIds.has(s.id) ? ' multi' : ''))
            + (disabled ? ' row-disabled' : '')
            + '" style="--group-depth:' + depth + '" data-id="' + escHtml(s.id) + '"'
            + (inServerTree ? ' data-server="' + escHtml(serverId) + '"' : '')
            + ' onmousedown="if(event.shiftKey||event.ctrlKey||event.metaKey)event.preventDefault()"'
            + (inServerTree ? ' onclick="onServerTaskClick(event,this,false)">' : ' onclick="onRowClick(event,this.dataset.id)">')
            + (scheduled
                ? '<span class="row-dot ' + (disabled ? 'disabled' : 'enabled')
                  + '" title="' + (disabled ? 'Enable' : 'Disable')
                  + '" data-enabled="' + escHtml(s.enabled) + '" onclick="event.stopPropagation();'
                  + (inServerTree ? 'onServerTaskClick(event,this.parentElement,true)' : 'toggleEnabled(this.parentElement.dataset.id,this.dataset.enabled)') + '"></span>'
                : '<span class="row-dot ondemand" title="No schedule"></span>')
            + '<div class="row-info">'
            + '<div class="row-title">' + taskExecutorIcon(s.executor)
            + '<div class="row-name">' + escHtml(showGrp ? shortName : (s.name || '(unnamed)')) + '</div></div>'
            + '<div class="row-sub">' + escHtml(trigger) + (lastRun ? ' · ' + lastRun : '')
            + '<span class="row-mem"' + (currentNode ? ' data-mem="' + escHtml(s.id) + '"' : '') + '>'
            + (function() { var t = currentNode && _resources && _resources.Tasks && _resources.Tasks[s.id]; return t && t.Processes ? ' · ' + fmtMB(t.MemoryMB) + (t.CpuPct >= 0 ? ' · ' + t.CpuPct.toFixed(1) + '%' : '') : ''; })()
            + '</span></div>'
            + '</div>'
            + '<div class="row-right">'
            + '<span class="task-status ' + status + '">' + status + '</span>'
            + '<span class="row-counts"><span class="row-done">' + done + '</span><span class="row-total"> / ' + total + '</span></span>'
            + '</div>'
            + '</div>';
    });

    return html;
}

function filterList() { renderList(); }

// Обычный клик — одна задача. Ctrl — добавить/убрать, Shift — диапазон от якоря.
// Форма при этом остаётся на прежней задаче: набранное в ней не теряется.
function onRowClick(e, id) {
    var multi = e.ctrlKey || e.metaKey;
    if ((!multi && !e.shiftKey) || !selectedId || selectedId === '__new__') {
        _selAnchor = id;
        selectRow(id);
        return;
    }
    if (e.shiftKey) {
        var server = showServerTree ? window.TaskerBridge.context().nodeId || '' : undefined;
        var order = Array.from(document.querySelectorAll('#listScroll .schedule-row[data-id]'))
            .filter(function(el) { return el.dataset.server === server; })
            .map(function(el) { return el.dataset.id; });
        var a = order.indexOf(_selAnchor || selectedId), b = order.indexOf(id);
        if (a < 0 || b < 0) { a = b = order.indexOf(id); }
        if (!multi) selectedIds = new Set([selectedId]);
        order.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(function(x) { selectedIds.add(x); });
    } else {
        _selAnchor = id;
        if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
        if (!selectedIds.size) { deselect(); return; }
        if (id === selectedId) {
            // Форму показывала снятая задача — переключаемся на оставшуюся.
            var rest = Array.from(selectedIds);
            selectRow(rest[rest.length - 1], true);
            return;
        }
    }
    renderList();
    renderBulkState();
    // Кнопки шапки действуют на всё выделенное — пересчитать подписи и обработчики.
    var primary = schedules.find(function(s) { return s.id === selectedId; });
    if (primary) renderDetailActions(primary);
}

// Выделенные задачи: основная первой, дальше в порядке списка.
function _selectedList() {
    var primary = schedules.find(function(s) { return s.id === selectedId; });
    var rest = schedules.filter(function(s) { return s.id !== selectedId && selectedIds.has(s.id); });
    return (primary ? [primary] : []).concat(rest);
}

function _bulkCount() {
    return selectedId && selectedId !== '__new__' ? _selectedList().length : 0;
}

/// Плашка «выделено N» и подписи кнопок Save — чтобы было видно, куда уйдёт правка.
function renderBulkState() {
    var n  = _bulkCount();
    var el = document.getElementById('detailBulk');
    if (el) {
        el.style.display = n > 1 ? '' : 'none';
        el.textContent = n > 1
            ? n + ' tasks selected. Execution changes autosave to all of them. Settings changes apply to all except the name; '
              + 'Run, pause, Restart, Interrupt, Reset attempts and Eliminate also apply to all of them. '
              + 'Ctrl+click adds or removes a task, Shift+click selects a range.'
            : '';
    }
    document.querySelectorAll('.bulk-save').forEach(function(b) { b.textContent = _saveLabel(); });
}

function _saveLabel() {
    var n = _bulkCount();
    return n > 1 ? 'Save to ' + n + ' tasks' : 'Save';
}

function deselect() {
    if (!selectedId) return;
    resetPayloadEditor();
    selectedIds = new Set();
    selectedId = null;
    taskDraft = null;
    formDirty  = false;
    stopProcStatsPoll();
    closeSse();
    clearOutputPoll();
    _PS.save({ selectedId: null });
    renderList();
    renderGlobalStats();
}

// ── Nav / global stats ────────────────────────────────────────────────────────

function _lastOutputLine(s) {
    var raw = (s.last_output || '').replace(/\\n/g, '\n');
    var lines = raw.split('\n');
    for (var i = lines.length - 1; i >= 0; i--) {
        var t = lines[i].trim();
        if (t) return t;
    }
    return '';
}

function renderGlobalStats() {
    var NAV_PAGES = [
        { icon: (typeof ICONS !== 'undefined' ? ICONS.scheduler : ''), title: 'Cronopus',      desc: 'Runs .py, .js, .exe, .bat on cron or intervals (you are here)', url: '/tasker.html', color: 'var(--yellow-lo)' },
        { icon: (typeof ICONS !== 'undefined' ? ICONS.zp7       : ''), title: 'ZP7',        desc: 'ZennoPoster node and task control',                                                      url: '/?page=zp7',      color: 'var(--accent)' },
        { icon: (typeof ICONS !== 'undefined' ? ICONS.logs       : ''), title: 'allLogs',    desc: 'Log history from every ZP7 node, filtered by level, machine, project and thread.', url: '/?page=zp7#allLogs',     color: 'var(--green)' },
        { icon: (typeof ICONS !== 'undefined' ? ICONS.http       : ''), title: 'Traffic',    desc: 'HTTP traffic from the nodes and Cronopus, with details and replay.',   url: '/?page=zp7#traffic',     color: 'var(--yellow)' },
        { icon: (typeof ICONS !== 'undefined' ? ICONS.json       : ''), title: 'JSON',       desc: 'Interactive JSON tree with auth/captcha detection and replay.',       url: '/json',           color: 'var(--accent)' },
        { icon: (typeof ICONS !== 'undefined' ? ICONS.clips      : ''), title: 'Clips',      desc: 'Copy-paste snippets organised into a tree.',                       url: '/?page=clips',    color: 'var(--yellow-lo)' },
        { icon: (typeof ICONS !== 'undefined' ? ICONS.text       : ''), title: 'Text Tools', desc: 'URL encode/decode, C# escaper, Base64, JSON escape.',                 url: '/text.html',      color: 'var(--steel)' },
        { icon: (typeof ICONS !== 'undefined' ? ICONS.config     : ''), title: 'Config',     desc: 'Server status, configuration editor, log storage management.', url: '/?page=config',   color: 'var(--red-lo)' },
    ];
    document.getElementById('detailHeader').style.display  = 'none';
    document.getElementById('hResizer').style.display      = 'none';
    document.getElementById('bottomPanels').style.display  = 'none';;
    var dp = document.getElementById('detailPanel');
    if (dp) { dp.style.flex = ''; dp.style.height = ''; }
    var body = document.getElementById('detailBody');
    var prevScroll = body.scrollTop;

    var overviewTasks = overviewSources().flatMap(source => source.items);
    var total = overviewTasks.length, running = 0, scheduled = 0, errors = 0, off = 0;
    overviewTasks.forEach(function(s) {
        var st = getTaskStatus(s);
        if (st === 'running') running++;
        if (st === 'planned') scheduled++;
        if (st === 'fail')    errors++;
        if ((s.schedule_mode || 'off') !== 'off' && s.enabled === 'false') off++;
    });

    var statTiles =
        '<div class="ov-summary">'
        + '<div class="ov-stat"><span class="ov-stat-num">' + total + '</span><span class="ov-stat-label">Tasks</span></div>'
        + '<div class="ov-stat"><span class="ov-stat-num green">' + running + '</span><span class="ov-stat-label">Running</span></div>'
        + '<div class="ov-stat"><span class="ov-stat-num accent">' + scheduled + '</span><span class="ov-stat-label">Scheduled</span></div>'
        + '<div class="ov-stat"><span class="ov-stat-num' + (errors ? ' red' : '') + '">' + errors + '</span><span class="ov-stat-label">Errors</span></div>'
        + '<div class="ov-stat"><span class="ov-stat-num muted">' + off + '</span><span class="ov-stat-label">Disabled</span></div>'
        + '</div>';

    if (document.getElementById('taskOverview')) {
        body.querySelector('.ov-summary').outerHTML = statTiles;
        updateTaskOverview();
        return;
    }

    var links = NAV_PAGES.map(function(p) {
        return '<a class="ov-link" href="' + p.url + '" style="--card-color:' + p.color + '">' + p.title + '</a>';
    }).join('');

    body.innerHTML =
        '<div class="ov-wrap">'
        + statTiles
        + '<section id="machineStats" aria-label="Machine status"></section>'
        + '<tasker-history></tasker-history>'
        + '<section id="taskOverview" aria-label="Task overview">' + renderTaskOverview() + '</section>'
        + '<div class="ov-links">' + links + '</div>'
        + '</div>';
    renderMachineStats();
    refreshServerTree();
    refreshMachineStats();
    body.scrollTop = prevScroll;
}

// ── Select / detail ───────────────────────────────────────────────────────────

var _remoteSelectSeq = 0;
async function selectRow(id, keepSelection, initialTab) {
    if (window.TaskerBridge && window.TaskerBridge.remote()) {
        var seq = ++_remoteSelectSeq, context = window.TaskerBridge.context();
        try {
            var full = await window.TaskerBridge.detail(id);
            if (seq !== _remoteSelectSeq || !window.TaskerBridge.isCurrent(context)) return;
            schedules = schedules.map(function(s) { return s.id === id ? full : s; });
        } catch(e) { if (e.name !== 'AbortError') window.TaskerBridge.status(e.message); return; }
    }
    if (selectedId === id) captureTaskDraft();
    else { resetPayloadEditor(); taskDraft = null; formDirty = false; _formBaseline = {}; }
    if (!keepSelection) selectedIds = new Set([id]);
    selectedIds.add(id);
    selectedId = id;
    stopProcStatsPoll();
    if (window.TaskerBridge && window.TaskerBridge.remote()) window.TaskerBridge.lastSelected(id);
    else _PS.save({ selectedId: id });
    var s = schedules.find(function(x) { return x.id === id; });
    if (!s) return;
    renderList();
    showDetailHeader(s);
    activeTab = initialTab && initialTab !== 'schedule' ? initialTab : 'execution';
    setActiveTab(activeTab);
    renderDetail(taskDraft || s);
    showBottomPanels(s);
}

function showDetailHeader(s) {
    document.getElementById('detailHeader').style.display = '';
    document.getElementById('detailTitle').textContent = s.name || '(unnamed)';
    document.getElementById('detailSub').textContent   = s.script_path || '';
    renderDetailActions(s);
}

function renderDetailActions(s) {
    var id         = s.id || '';
    // При нескольких выделенных Run, пауза, Resume, Restart, Interrupt и удаление
    // действуют на все; кнопки считают своё состояние по всей выделенной группе.
    var n          = _bulkCount();
    var many       = n > 1;
    var sel        = many ? _selectedList() : [s];
    // Pause relates to the schedule: an on-demand task has nothing to pause.
    var schedSel   = sel.filter(function(x) { return (x.schedule_mode || 'off') !== 'off'; });
    var scheduled  = schedSel.length > 0;
    var anyOn      = schedSel.some(function(x) { return x.enabled !== 'false'; });
    var held       = sel.some(scheduleHeld);
    var onTitle    = many ? ' — ' + n + ' selected tasks' : '';
    var prevCount  = document.getElementById('runCount');
    var countVal   = prevCount && prevCount.value ? prevCount.value : '1';
    var arg        = JSON.stringify(id);
    function action(icon, label, handler, attrs, disabled) {
        return window.ActionIcons.button(icon, { label: label, disabled: disabled,
            attrs: Object.assign({ onclick: handler }, attrs || {}) });
    }

    document.getElementById('detailActions').innerHTML =
        (many ? '<span class="action-selection" role="status">' + n + ' selected</span>' : '')
        + '<div class="action-group">'
        + '<input type="number" class="form-input" id="runCount" value="' + escHtml(countVal) + '" min="1" max="' + MAX_BURST + '"'
        +   ' aria-label="Runs to queue" title="How many runs to queue. They start as threads free up." style="width:54px;text-align:center;padding:2px 4px">'
        + action('run', (_isJs(s.executor) && !many ? 'Run npm script' : 'Run') + onTitle, many ? 'runSelected()' : 'runNow(' + arg + ')')
        + (scheduled ? action(anyOn ? 'pause' : 'schedule',
            (anyOn ? 'Pause schedule (running instances continue; use Interrupt to stop them)' : 'Enable schedule')
                + (many ? ' — ' + schedSel.length + ' scheduled of ' + n + ' selected' : ''),
            many ? 'toggleEnabledSelected()' : 'toggleEnabled(' + arg + ',' + JSON.stringify(s.enabled || 'true') + ')',
            { id: 'scheduleToggle' }, !!(_scheduleAction && _scheduleAction.busy && _taskerCurrent(_scheduleAction.context))) : '')
        + (held ? action('resume', 'Clear script pause and deferral' + onTitle, many ? 'resumeSelected()' : 'resumeSchedule(' + arg + ')') : '')
        + action('restart', 'Restart' + onTitle, many ? 'restartSelected()' : 'restartNow(' + arg + ')')
        + action('interrupt', 'Interrupt' + onTitle, many ? 'stopSelected()' : 'stopNow(' + arg + ')')
        + action('resetAttempts', 'Reset attempts' + onTitle, 'resetAttempts()', { title: 'Reset successful and failed attempt counters' + onTitle })
        + action('delete', 'Eliminate' + onTitle, many ? 'deleteSelected()' : 'deleteSchedule(' + arg + ',' + JSON.stringify(s.name || '') + ')')
        + action('duplicate', 'Duplicate task', 'duplicateSchedule(' + arg + ')')
        + (!(window.TaskerBridge && window.TaskerBridge.remote()) ? action('upload', 'Upload task to a connected server', 'uploadSchedule(' + arg + ')') : '')
        + '</div>'
        + '<div class="action-group">'
        + (s.script_path ? action('script', 'Open script file', 'openScriptFile(this.dataset.fp)', { 'data-fp': s.script_path }) : '')
        + (s.script_path ? action('folder', 'Open script folder', 'openScriptFolder(this.dataset.fp)', { 'data-fp': s.script_path }) : '')
        + '</div>'
        + '<div class="action-group">'
        + (s.script_path ? action('terminal', 'Open terminal', 'openInTerminal(' + arg + ')') : '')
        + (s.executor === 'csx' ? action('build', 'Build csx', 'buildCsx(' + arg + ')') : '')
        + '</div>';

    // Discover npm scripts and dependency installation actions asynchronously.
    var seq = ++_extActionsSeq;
    if (_needsConfig(s.executor)) extendDetailActions(s, seq);
}

// Each render bumps the counter; a slower earlier extendDetailActions sees it is stale and drops its group.
var _extActionsSeq = 0;

// ── Package / Install actions (discovered through scan-folder) ──────────────

async function extendDetailActions(s, seq) {
    var res, info;
    try {
        res  = await taskerFetch('/tasker/scan-folder?id=' + encodeURIComponent(s.id));
        info = await res.json();
    } catch(e) { return; }
    if (seq !== _extActionsSeq) return;

    var group = document.createElement('div');
    group.className = 'action-group';
    group.id = 'extActionGroup';

    // npm scripts dropdown
    if (_isJs(s.executor)) {
        try {
            var pkgRes   = await taskerFetch('/tasker/package-scripts?id=' + encodeURIComponent(s.id));
            var pkgData  = await pkgRes.json();
            if (seq !== _extActionsSeq) return;
            var scripts  = pkgData.scripts || {};
            var names    = Object.keys(scripts);
            if (names.length > 0) {
                var sel = document.createElement('select');
                sel.id  = 'npmScriptSelect';
                sel.style.cssText = 'background:var(--bg);border:1px solid var(--accent);border-radius:3px;padding:2px 5px;color:var(--accent);font-size:10px;cursor:pointer;';
                sel.title = 'Select npm script to run';
                sel.setAttribute('aria-label', 'npm script');

                // detect currently selected from args
                var currentArgs = s.args || '';
                var NPM_PREFIX  = '__npm_run__';
                var currentScript = currentArgs.startsWith(NPM_PREFIX)
                    ? currentArgs.slice(NPM_PREFIX.length)
                    : '';

                names.forEach(function(name) {
                    var opt = document.createElement('option');
                    opt.value = name;
                    opt.textContent = name;
                    if (name === currentScript) opt.selected = true;
                    sel.appendChild(opt);
                });

                // if no args yet — select first and persist
                if (!currentScript && names.length > 0) {
                    sel.value = names[0];
                    _saveNpmScript(s.id, names[0]);
                }

                sel.addEventListener('change', function() {
                    _saveNpmScript(s.id, sel.value);
                    updateRunLabel();
                });

                group.appendChild(sel);

                function updateRunLabel() {
                    var runBtn = document.querySelector('#detailActions [data-action="run"]');
                    if (runBtn && _bulkCount() <= 1 && seq === _extActionsSeq)
                        window.ActionIcons.set(runBtn, 'run', 'Run npm script: ' + sel.value);
                }
                updateRunLabel();
            }
        } catch(e) {}
    }

    if (_isJs(s.executor)) {
        group.insertAdjacentHTML('beforeend', window.ActionIcons.button('package', {
            label: (info.has_package_json ? 'Edit' : 'Create') + ' package.json' }));
        group.lastElementChild.onclick = function() { openCmModal(s, 'package'); };
    }

    var canInstall = _isJs(s.executor) || info.has_requirements;
    if (canInstall) {
        var instLabel = _isJs(s.executor) ? 'npm install' : 'pip install';
        group.insertAdjacentHTML('beforeend', window.ActionIcons.button('install', { label: instLabel }));
        var instBtn = group.lastElementChild;
        instBtn.onclick = function() { runInstall(s, instBtn); };
    }

    // The npm-scripts fetch above is a second await; re-check before touching the DOM.
    if (seq !== _extActionsSeq) return;
    var actionsEl = document.getElementById('detailActions');
    if (actionsEl && group.childElementCount) actionsEl.appendChild(group);
}

async function _saveNpmScript(scheduleId, scriptName) {
    var s = schedules.find(function(x) { return x.id === scheduleId; });
    if (!s) return;
    var newArgs = '__npm_run__' + scriptName;
    if (s.args === newArgs) return;
    s.args = newArgs;
    try {
        await taskerFetch('/tasker/save', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify(Object.assign({}, s, { args: newArgs })),
        });
    } catch(e) {}
}

// ── Install stream ────────────────────────────────────────────────────────────

function runInstall(s, btn) {
    if (window.TaskerBridge && window.TaskerBridge.remote()) { window.RemoteOutput.install(s.id,btn); return; }
    btn.disabled    = true;
    window.ActionIcons.set(btn, 'loading', 'Installing dependencies…');
    switchTab('output');

    var box = _getOutputBox();
    if (box) { box.innerHTML = ''; }
    stopLiveWatch();
    _setLive(true);

    var src = new EventSource('/tasker/install/stream?id=' + encodeURIComponent(s.id));

    src.addEventListener('output', function(e) {
        try {
            var d = JSON.parse(e.data);
            if (!box) return;
            var atBottom = _outputAutoScroll && box.scrollHeight - box.scrollTop - box.clientHeight < 40;
            _putOutputLine(box, d);
            if (atBottom) box.scrollTop = box.scrollHeight;
        } catch(err) {}
    });

    src.addEventListener('done', function() {
        src.close();
        startLiveWatch(selectedId);
        btn.disabled    = false;
        window.ActionIcons.set(btn, 'install', _isJs(s.executor) ? 'npm install' : 'pip install');
    });

    src.onerror = function() {
        src.close();
        startLiveWatch(selectedId);
        btn.disabled    = false;
        window.ActionIcons.set(btn, 'error', 'Dependency installation failed');
        setTimeout(function() {
            window.ActionIcons.set(btn, 'install', _isJs(s.executor) ? 'npm install' : 'pip install');
        }, 3000);
    };
}

// ── CodeMirror config modal ───────────────────────────────────────────────────

async function openCmModal(s, type) {
    type = type || 'config';
    _cmScheduleId = s.id;

    var res, data;
    try {
        res  = await taskerFetch('/tasker/config-file?id=' + encodeURIComponent(s.id) + '&type=' + encodeURIComponent(type));
        data = await res.json();
    } catch(e) { Dialog.error(e.message); return; }

    var mode  = _isJs(s.executor) ? 'javascript' : 'python';
    var title = type === 'package' ? 'package.json'
              : _isJs(s.executor) ? 'config.json' : 'config.py';
    _cmFilePath = data.path || '';

    document.getElementById('cmTitle').textContent = title + (_cmFilePath ? ' — ' + _cmFilePath : '');
    document.getElementById('cmBody').innerHTML    = '<textarea id="cmTextarea"></textarea>';
    document.getElementById('cmOverlay').classList.add('open');

    if (_cmEditor) { try { _cmEditor.toTextArea(); } catch(e) {} _cmEditor = null; }

    _cmEditor = CodeMirror.fromTextArea(document.getElementById('cmTextarea'), {
        mode:           mode,
        theme:          'default',
        lineNumbers:    true,
        indentUnit:     2,
        tabSize:        2,
        indentWithTabs: false,
        lineWrapping:   false,
        autofocus:      true,
    });
    _cmEditor.setValue(data.ok ? (data.content || '') : '');
    setTimeout(function() { _cmEditor.refresh(); }, 50);
}

function closeCmModal() {
    document.getElementById('cmOverlay').classList.remove('open');
}

async function saveCmConfig() {
    if (!_cmEditor || !_cmFilePath) return;
    try {
        var res  = await taskerFetch('/tasker/config-file', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify({ path: _cmFilePath, content: _cmEditor.getValue() }),
        });
        var data = await res.json();
        if (data.ok) closeCmModal();
        else Dialog.error(data.error || 'Save failed');
    } catch(e) { Dialog.error(e.message); }
}

// ── Bottom panels ─────────────────────────────────────────────────────────────

function showBottomPanels(s) {
    var bp = document.getElementById('bottomPanels');
    bp.style.display = 'flex';
    bp.style.flexDirection = 'column';
    document.getElementById('hResizer').style.display = '';
    curProject = '';
    curTaskId  = s.schedule_tag || s.name || s.id;
    curRunId   = s.last_run_id  || '';
    // Окно чистится сразу: иначе строки новой задачи дописывались к старой,
    // пока история ещё в пути.
    var box = _getOutputBox();
    if (box) box.innerHTML = '<div class="out-line empty">(no output yet)</div>';
    loadOutput(s.id, true);
    startSseOutput(s.id);
}

function renderDetail(s) {
    syncTrafficTab(s);
    if      (activeTab === 'settings') renderSettings(s);
    else if (activeTab === 'payload') renderPayloadTab(s);
    else if (activeTab === 'traffic')  renderTrafficTab(s);
    else                               renderExecution(s);
    _captureBaseline();
    renderBulkState();
}

// Запоминаем поля ровно такими, какими их собрала форма сразу после отрисовки:
// сравнивать с записью из БД нельзя — JSON браузера и расписания форма
// сериализует по-своему, и неизменённое поле выглядело бы изменённым.
function _captureBaseline() {
    if (!selectedId || selectedId === '__new__') return;
    var prev   = schedules.find(function(x) { return x.id === selectedId; }) || {};
    var fields = collectScheduleFields(prev);
    Object.keys(fields).forEach(function(k) {
        if (!formDirty || !(k in _formBaseline)) _formBaseline[k] = fields[k];
    });
}

function syncTrafficTab(s) {
    var available = s.executor === 'xml';
    document.querySelector('.dtab[data-tab="traffic"]').style.display = available ? '' : 'none';
    if (!available) {
        closeSse();
        if (activeTab === 'traffic') {
            activeTab = 'execution';
            setActiveTab(activeTab);
            _PS.save({ activeTab: activeTab });
        }
    }
}

function renderTrafficTab(s) {
    document.getElementById('detailBody').innerHTML =
        '<div style="display:flex;flex-direction:column;gap:5px;height:100%;min-height:0;">'
        + '<div style="display:flex;gap:0;flex:1;min-height:0;overflow:hidden;">'
        // HTTP panel
        + '<div class="log-panel" id="logPanelHttp" style="flex:1;">'
        + '<div class="log-panel-header">'
        + '<div class="log-panel-title"><span class="icon">🌐</span> HTTP</div>'
        + '<div class="log-panel-filter">'
        + '<select id="httpMethod" onchange="loadHttp()"><option value="">All Methods</option><option>GET</option><option>POST</option><option>PUT</option></select>'
        + '<select id="httpStatus" onchange="loadHttp()"><option value="">All Status</option><option value="2">2xx</option><option value="4">4xx</option><option value="5">5xx</option></select>'
        + '<input id="httpUrl" placeholder="URL..." style="width:80px" oninput="loadHttp()">'
        + '<input id="httpLimit" type="number" value="50" min="10" max="500" style="width:46px" onchange="loadHttp()">'
        + '<button class="panel-refresh" onclick="loadHttp()">↺</button>'
        + '</div></div>'
        + '<div class="log-panel-scroll" id="httpScroll"><div class="log-empty">No traffic</div></div>'
        + '</div>'
        + '</div></div>';

    loadHttp();
    startSse();
}

function switchTab(tab) {
    if (tab === 'schedule') tab = 'execution';
    if (activeTab === 'payload') _collectValues();
    pmSequence++;
    captureTaskDraft();
    activeTab = tab;
    setActiveTab(tab);
    _PS.save({ activeTab: tab });
    if (tab !== 'execution') stopProcStatsPoll();
    if (tab !== 'traffic') closeSse();
    var s = taskDraft || schedules.find(function(x) { return x.id === selectedId; });
    if (!s) return;
    renderDetail(s);
}

function setActiveTab(tab) {
    document.querySelectorAll('.dtab').forEach(function(el) {
        el.classList.toggle('active', el.dataset.tab === tab);
    });
}

// ── Execution tab ─────────────────────────────────────────────────────────────

var _procStatsPoll = null;
var _queuePoll     = null;
var _executionPollVersion = 0;

function stopProcStatsPoll() {
    // Clearing timers does not cancel requests already in flight.
    _executionPollVersion++;
    if (_procStatsPoll) { clearInterval(_procStatsPoll); _procStatsPoll = null; }
    if (_queuePoll)     { clearInterval(_queuePoll);     _queuePoll     = null; }
}

var _instCache = {};
var _commandCache = Object.create(null);

function executionLimitsHtml(s) {
    return '<div class="execution-limits" data-executor="' + escHtml(s.executor || '') + '">'
        + '<div class="info-card-title">Threads &amp; limits</div><div class="limit-fields"><div>'
        + '<label class="form-label" for="f_max_threads" id="threadsLabel" title="Maximum number of simultaneous task instances.">Threads</label>'
        +   '<input class="form-input" id="f_max_threads" type="number" min="1" max="256" style="width:70px" value="' + (s.max_threads || '1') + '" oninput="onThreadsChanged()">'
        + '</div><div><label class="form-label" for="f_on_overlap" id="overlapLabel">When full</label>'
        + '<select class="form-input" id="f_on_overlap" onchange="onOverlapChanged()">'
        + '<option value="skip"         ' + (s.on_overlap === 'skip'         ? 'selected' : '') + '>Skip</option>'
        + '<option value="parallel"     ' + (s.on_overlap === 'parallel'     ? 'selected' : '') + '>Queue</option>'
        + '<option value="kill_restart" ' + (s.on_overlap === 'kill_restart' ? 'selected' : '') + '>Kill &amp; restart</option>'
        + '</select>'
        + '</div><div><label class="form-label" for="f_timeout_seconds" title="Seconds before a run is stopped. Set to 0 for no limit.">Max runtime</label>'
        +   '<input class="form-input" id="f_timeout_seconds" type="number" min="0" max="604800" style="width:90px" value="' + (s.timeout_seconds || '0') + '">'
        + '</div></div></div>';
}

function executionEditorKey(s) {
    return JSON.stringify([loadedTaskServer,s.id,s.schedule_mode,s.schedule_json,s.cron,s.enabled,s.executor,s.max_threads,s.on_overlap,s.timeout_seconds]);
}

function renderExecution(s) {
    stopProcStatsPoll();
    var pollVersion = _executionPollVersion;
    function isCurrentPoll() {
        return pollVersion === _executionPollVersion && selectedId === s.id && activeTab === 'execution';
    }
    var status    = getTaskStatus(s);
    var total     = parseInt(s.runs_total)   || 0;
    var done      = parseInt(s.runs_success) || 0;
    var fail      = total - done;
    var lastRun   = s.last_run  || '—';
    var lastExit  = s.last_exit || '—';
    var trigger   = triggerLabel(s);
    var isRunning = status === 'running';
    // Многопоточная задача: ёмкость больше одной нити либо очередь поверх неё.
    var isMulti = (parseInt(s.max_threads || '1', 10) || 1) > 1 || s.on_overlap === 'parallel';

    var executionHtml =
        '<div class="detail-grid execution-grid">'
        + '<div class="detail-section">'
        + '<div class="execution-stats"><div class="info-card-title">Execution</div>'
        + infoRow('Command', '<code id="executionCommand" style="white-space:pre-wrap;overflow-wrap:anywhere;user-select:text">' + escHtml(_commandCache[s.id] || 'Loading…') + '</code>')
        + infoRow('Status',     '<span class="' + (isRunning ? 'green' : status === 'error' ? 'red' : '') + '">' + status + '</span>')
        + infoRow('Is Working', isRunning ? '<span class="green">Yes</span>' : 'No')
        + infoRow('Done',       '<span class="green">' + done + '</span>')
        + infoRow('Total',      total)
        + infoRow('Failed',     fail > 0 ? '<span class="red">' + fail + '</span>' : '0')
        + infoRow('Last Exit',  lastExit === '0' ? '<span class="green">0</span>' : lastExit === '-1' ? '<span class="red">-1</span>' : lastExit)
        + (isRunning && !isMulti
            ? infoRow('PID',    '<span id="procPid"    class="accent">—</span>')
            + infoRow('Uptime', '<span id="procUptime" class="accent">—</span>')
            + infoRow('Memory', '<span id="procMem"    class="accent">—</span>')
            : '')
        + (isRunning
            ? infoRow('Resources', '<span id="procTotalMem" class="accent" title="All instances with their child processes">' + (taskMemText(s.id) || '—') + '</span>')
            : '')
        + '</div>' + executionLimitsHtml(s) + '</div>'
        + '<div class="detail-section scheduler-card">'
        + '<div class="info-card-title">Scheduler</div><div class="scheduler-summary">'
        // Строка Active есть только у задачи с расписанием.
        + ((s.schedule_mode || 'off') !== 'off'
            ? infoRow('Active', s.enabled !== 'false' ? '<span class="green">True</span>' : '<span class="red">False</span>')
            : '')
        + infoRow('Last Run',   lastRun)
        + (s.schedule_paused === 'true' ? infoRow('Script pause', 'Paused') : '')
        + (Date.parse(s.deferred_until || '') > Date.now()
            ? infoRow('Deferred until', escHtml(new Date(s.deferred_until).toLocaleString())) : '')
        + (scheduleHeld(s) && s.defer_reason ? infoRow('Reason', escHtml(s.defer_reason)) : '')
        + infoRow('Period',     trigger)
        + '</div><div id="inlineSchedule"></div></div>'
        + (isRunning
            ? '<div class="detail-section" id="instancesCard"><div class="info-card-title">Active instances<span class="inst-count" id="instancesCount">' + ((_instCache[s.id] || {}).count || '') + '</span></div><div class="inst-list" id="instancesList">' + ((_instCache[s.id] || {}).html || '—') + '</div></div>'
            : '')
        // Очередь скрыта, пока в ней пусто, и раскрывается опросом. Прежнее условие
        // (isRunning && isMulti) прятало её у однопоточной задачи — а залп «N раз»
        // при max_threads=1 живёт целиком в очереди и был бы не виден вовсе.
        + '<div class="detail-section" id="queueCard" style="display:none"><div class="info-card-title">Queue (pending)</div><div id="queueList">—</div>'
        + '<button class="btn sm" style="margin-top:4px" onclick="clearQueue(\'' + escHtml(s.id) + '\')">Clear queue</button></div>'
        + '</div>';

    var body = document.getElementById('detailBody');
    var editor = document.getElementById('inlineSchedule');
    var key = executionEditorKey(s);
    // Keep the live controls, focus and preview intact when only runtime counters change.
    if (editor?.parentElement && editor._scheduleKey === key) {
        var fresh = document.createElement('div');
        fresh.innerHTML = executionHtml;
        var card = editor.parentElement;
        var grid = card.parentElement;
        card.querySelector('.scheduler-summary').replaceWith(fresh.querySelector('.scheduler-summary'));
        grid.querySelector('.execution-stats').replaceWith(fresh.querySelector('.execution-stats'));
        while (card.nextElementSibling) card.nextElementSibling.remove();
        grid.append(...fresh.querySelectorAll('#instancesCard, #queueCard'));
    } else {
        body.innerHTML = executionHtml;
        editor = document.getElementById('inlineSchedule');
        if (editor) {
            onThreadsChanged();
            renderSchedule(s, editor);
            editor._scheduleKey = key;
            if (editor.parentElement && s.id && selectedId !== '__new__') {
                editor._autosave = { id:s.id, context:_taskerContext(), baseline:collectScheduleFields(s),
                    revision:s._revision, settingsDirty:formDirty };
            }
        }
    }

    if (isRunning) {
        var id = s.id;

        function pollStats() {
            if (!isCurrentPoll()) return;
            taskerFetch('/tasker/process-stats?id=' + encodeURIComponent(id))
                .then(function(r) { return r.json(); })
                .then(function(d) {
                    if (!isCurrentPoll()) return;
                    var elPid    = document.getElementById('procPid');
                    var elUptime = document.getElementById('procUptime');
                    if (!elPid) { stopProcStatsPoll(); return; }
                    if (!d.running) { stopProcStatsPoll(); return; }
                    elPid.textContent    = d.pid > 0 ? d.pid : '—';
                    elUptime.textContent = d.uptimeSec + 's';
                }).catch(function() {});
        }

        function pollInstances() {
            if (!isCurrentPoll()) return;
            taskerFetch('/tasker/instances?id=' + encodeURIComponent(id))
                .then(function(r) { return r.json(); })
                .then(function(list) {
                    if (!isCurrentPoll()) return;
                    updateInstanceResources(id, list);
                }).catch(function() {});
        }

        updateInstanceResources(id);
        if (!isMulti) pollStats();
        pollInstances();
        _procStatsPoll = setInterval(function() {
            if (!isMulti) pollStats();
            pollInstances();
        }, 2000);
    }

    refreshExecutionCommand(s.id);
    startQueuePoll(s.id);
}

async function refreshExecutionCommand(id) {
    var el = document.getElementById('executionCommand');
    if (!el || selectedId !== id || activeTab !== 'execution') return;
    try {
        var res = await taskerFetch('/tasker/args-preview', { method:'POST', headers:{'Content-Type':'application/json'},
            body: JSON.stringify({id:id}) });
        var data = await res.json();
        if (selectedId !== id || activeTab !== 'execution' || document.getElementById('executionCommand') !== el) return;
        el.textContent = data.ok ? (data.command || data.note || '—') : (data.error || 'Cannot build command');
        _commandCache[id] = el.textContent;
    } catch(e) {
        if (document.getElementById('executionCommand') === el) el.textContent = e.message;
    }
}

/// Очередь опрашивается независимо от того, идёт ли прогон: залп «N раз» на
/// однопоточной задаче виден только здесь, а в паузе между прогонами статус
/// задачи успевает стать idle — по нему очередь пряталась бы и появлялась.
function startQueuePoll(id) {
    var pollVersion = _executionPollVersion;
    function isCurrentPoll() {
        return pollVersion === _executionPollVersion && selectedId === id && activeTab === 'execution';
    }
    function poll() {
        if (!isCurrentPoll()) return;
        taskerFetch('/tasker/queue?id=' + encodeURIComponent(id))
            .then(function(r) { return r.json(); })
            .then(function(list) {
                if (!isCurrentPoll()) return;
                var card = document.getElementById('queueCard');
                var el   = document.getElementById('queueList');
                if (!card || !el) { if (_queuePoll) { clearInterval(_queuePoll); _queuePoll = null; } return; }

                var pending = (list || []).filter(function(q) { return q.status === 'pending'; });
                card.style.display = pending.length ? '' : 'none';
                if (!pending.length) return;

                var manual = pending.filter(function(q) { return q.origin === 'manual'; }).length;
                el.textContent = manual === pending.length ? pending.length + ' pending (Run)'
                               : manual === 0              ? pending.length + ' pending'
                               : pending.length + ' pending, ' + manual + ' of them from Run';
            }).catch(function() {});
    }
    poll();
    _queuePoll = setInterval(poll, 2000);
}

function infoRow(key, val) {
    return '<div class="info-row"><span class="info-key">' + key + '</span><span class="info-val">' + val + '</span></div>';
}

// ── Settings tab ──────────────────────────────────────────────────────────────

function newSchedule() {
    selectedIds = new Set();
    selectedId = '__new__';
    formDirty  = true;
    renderList();
    var s = { id:'', name:'', executor:'python', script_path:'', args:'',
              enabled:'false', cron:'', on_overlap:'skip', max_threads:'1',
              timeout_seconds:'0',
              use_venv:'false', schedule_mode:'off', schedule_json:'' };
    taskDraft = Object.assign({}, s);
    document.getElementById('detailHeader').style.display = '';
    document.getElementById('detailTitle').textContent = 'New task';
    document.getElementById('detailSub').textContent = '';
    document.getElementById('detailActions').innerHTML = '';
    document.getElementById('bottomPanels').style.display = 'none';
    document.getElementById('hResizer').style.display     = 'none';
    closeSseOutput();
    var dp = document.getElementById('detailPanel');
    dp.style.flex = ''; dp.style.height = '';
    activeTab = 'settings';
    setActiveTab('settings');
    renderSettings(s);
}

// ── Executor capabilities ─────────────────────────────────────────────────────
//
// Форма Settings зависит от экзекутора: у части задач путь — это файл, у части
// папка. Аргументы прячутся там, где ими управляет не пользователь: у npm их
// пишет выпадашка скриптов проекта.

var EXECUTORS = ['python','node','ts-node','npm','exe','cmd','bat','bash','ps1',
                 'csx','xml','bas'];

var EXECUTOR_SPEC = {
    'python':       { label: 'Script (.py)',      pick: 'file'   },
    'node':         { label: 'Script (.js)',      pick: 'file'   },
    'ts-node':      { label: 'Script (.ts)',      pick: 'file'   },
    'npm':          { label: 'Project folder',    pick: 'folder', noArgs: true },
    'exe':          { label: 'Executable (.exe)', pick: 'file'   },
    'cmd':          { label: 'Command',           pick: 'none'   },
    'bat':          { label: 'Script (.bat)',     pick: 'file'   },
    'bash':         { label: 'Script (.sh)',      pick: 'file'   },
    'ps1':          { label: 'Script (.ps1)',     pick: 'file'   },
    'csx':          { label: 'Script (.csx)',     pick: 'file'   },
    'bas':          { label: 'BAS project (.xml)', pick: 'file', noArgs: true },
    'xml':          { label: 'Template (.xml)',   pick: 'file'   },
};

function execSpec(executor) {
    return EXECUTOR_SPEC[executor] || EXECUTOR_SPEC['python'];
}

function renderSettings(s) {
    syncTrafficTab(s);
    var id   = s.id || '';
    var spec = execSpec(s.executor);
    const previous = document.getElementById('settingsForm')?._detailSave;

    document.getElementById('detailBody').innerHTML =
        '<div class="form-grid" id="settingsForm">'
        + '<div class="form-label">Name</div>'
        + '<input class="form-input" id="f_name" value="' + escHtml(s.name) + '">'
        + '<div class="form-label">Executor</div>'
        + '<select class="form-input" id="f_executor" onchange="onExecutorChange()">'
        // Экзекутор удалённой задачи оставляем в списке: иначе select молча
        // выберет первый пункт и первое же сохранение подменит его на python.
        + (EXECUTORS.indexOf(s.executor) < 0 && s.executor ? [s.executor] : []).concat(EXECUTORS).map(function(e) {
            return '<option ' + (s.executor === e ? 'selected' : '') + '>' + e + '</option>';
        }).join('') + '</select>'
        + '<div class="form-label" id="f_script_label">' + spec.label + '</div>'
        + '<div id="f_script_wrap">' + scriptFieldHtml(s, spec) + '</div>'
        + '<div class="form-label" id="f_args_label"' + (spec.noArgs ? ' style="display:none"' : '') + '>Arguments</div>'
        + '<input class="form-input" id="f_args" value="' + escHtml(s.args) + '"' + (spec.noArgs ? ' style="display:none"' : '') + '>'
        + venvRowHtml(s, id)
        + browserSectionHtml(s)
        + (id ? '<div class="form-actions"><span role="status" data-save-state></span></div>'
              : '<div class="form-actions"><button class="btn primary" onclick="saveSchedule()">Create task</button></div>')
        + '</div>';

    if (s.executor === 'xml') browserSyncRows();
    if (id) bindDetailSave(document.getElementById('settingsForm'),s,()=>collectScheduleFields(s),previous);
}

/// Поле пути: файл с пикером, папка с пикером каталога либо команда без пикера.
function scriptFieldHtml(s, spec) {
    var input = '<input class="form-input" id="f_script_path" style="flex:1;" value="' + escHtml(s.script_path) + '" placeholder="'
              + (spec.pick === 'none' ? 'command to run' : '/path/to/script or folder') + '" onchange="onScriptPathChange()">';
    if (spec.pick === 'none') return '<div style="display:flex;gap:4px;">' + input + '</div>';

    var btn = spec.pick === 'folder'
        ? '<button type="button" class="btn sm" onclick="pickPath(&#39;folder&#39;)" title="Pick a folder">📁</button>'
        : '<button type="button" class="btn sm" onclick="pickPath(&#39;file&#39;)" title="Pick a file">📄</button>';
    return '<div style="display:flex;gap:4px;">' + input + btn + '</div>';
}

/// venv нужен только питону: остальные экзекуторы про него ничего не знают.
function venvRowHtml(s, id) {
    if (s.executor !== 'python') return '';
    return '<div class="form-label">Use venv</div>'
        + '<div style="display:flex;gap:6px;align-items:center;">'
        + '<input type="checkbox" id="f_use_venv"' + (s.use_venv === 'true' ? ' checked' : '') + '>'
        + '<span style="color:var(--text2);font-size:10px;">the venv folder sits next to the script, the interpreter is the system one</span>'
        + '<button class="btn sm" onclick="ensureVenv(\'' + escHtml(id) + '\')" style="padding:3px 8px;">Create now</button>'
        + '</div>';
}

/// Смена экзекутора перерисовывает форму: набор полей у каждого свой.
function onExecutorChange() {
    var s = _formSnapshot();
    if (s.executor === 'bas' || taskDraft?.executor === 'bas') {
        s.payload_schema = '[]';
        s.payload_values = '{}';
        s.args = '';
        delete s._scriptPayload;
        delete s._basPath;
    }
    taskDraft = s;
    formDirty = true;
    renderSettings(s);
}

/// Текущее содержимое формы — чтобы перерисовка не теряла введённое.
function _formSnapshot() {
    var s = taskDraft || schedules.find(function(x) { return x.id === selectedId; }) || {};
    var snap = Object.assign({}, s);
    snap.name        = (document.getElementById('f_name')        || {}).value || '';
    snap.executor    = (document.getElementById('f_executor')    || {}).value || 'python';
    snap.script_path = (document.getElementById('f_script_path') || {}).value || '';
    snap.args        = (document.getElementById('f_args')        || {}).value || '';
    var venv = document.getElementById('f_use_venv');
    if (venv) snap.use_venv = venv.checked ? 'true' : 'false';
    if (document.getElementById('b_mode')) snap.browser_json = JSON.stringify(collectBrowser());
    return snap;
}

async function ensureVenv(id) {
    if (!id) { Dialog.info('Save the task first, then create the venv.'); return; }
    var res  = await taskerFetch('/tasker/ensure-venv', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ id: id }),
    });
    var data = await res.json();
    if (data.ok) Dialog.info('venv ready:\n\n' + data.interpreter);
    else         Dialog.error((data.log || []).join('\n') || data.error || 'venv was not created');
}

// ── Browser (xml) ─────────────────────────────────────────────────────────────
//
// Шаблон ZennoPoster всегда играется в браузере, и браузер этот может быть не
// наш: у антидетект-профиля свой отпечаток и свой прокси, поднимать поверх него
// Patchright бессмысленно. Поэтому режимов пять, а внешний подключается по CDP.
//
// Пресеты — это только заполнение полей: код у всех антиков один, разница лишь
// в URL и в том, как в ответе лежит эндпоинт.

var BROWSER_PRESETS = {
    adspower: {
        title: 'AdsPower',
        method: 'GET',
        url:    'http://local.adspower.net:50325/api/v1/browser/start?user_id={profile}',
        ws:     '{data.ws.puppeteer}',
        stopUrl:'http://local.adspower.net:50325/api/v1/browser/stop?user_id={profile}'
    },
    dolphin: {
        title: 'Dolphin Anty',
        method: 'GET',
        url:    'http://localhost:3001/v1.0/browser_profiles/{profile}/start?automation=1',
        ws:     'ws://127.0.0.1:{automation.port}{automation.wsEndpoint}',
        stopUrl:'http://localhost:3001/v1.0/browser_profiles/{profile}/stop'
    }
};

function browserDefaults() {
    return {
        mode: 'patchright', profile: '', cdp: '', close: true, headless: true,
        proxySource: 'payload',
        api: { method: 'GET', url: '', body: '', ws: '', stopMethod: 'GET', stopUrl: '' }
    };
}

function browserFromSaved(s) {
    var d = browserDefaults();
    if (!s.browser_json) return d;
    try {
        var p = JSON.parse(s.browser_json);
        return {
            mode:    p.mode    || d.mode,
            profile: p.profile || '',
            cdp:     p.cdp     || '',
            close:   p.close !== false,
            headless: p.headless !== false,
            proxySource: p.proxySource || d.proxySource,
            api:     Object.assign(d.api, p.api || {})
        };
    } catch (e) { return d; }
}

/// Блок браузера в Settings. Показывается только у xml: остальные экзекуторы
/// браузер не поднимают.
function browserSectionHtml(s) {
    if (s.executor !== 'xml') return '';
    var b = browserFromSaved(s);

    return '<div class="form-section">Browser</div>'
        + '<div class="form-label">Source</div>'
        + '<select class="form-input" id="b_mode" onchange="browserSyncRows()">'
        + [['patchright','Patchright (own browser)'],
           ['zennobrowser','ZennoBrowser'],
           ['shardx','ShardX'],
           ['cdp','External over CDP'],
           ['api','External via anti-detect API']]
            .map(function(o) { return '<option value="' + o[0] + '"' + (b.mode === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('')
        + '</select>'

        + '<div class="form-label" id="b_profile_label">Profile</div>'
        + '<div id="b_profile_wrap" style="display:flex;gap:6px;align-items:center;">'
        +   '<input class="form-input" id="b_profile" value="' + escHtml(b.profile) + '" placeholder="profile id" style="flex:1">'
        +   '<span style="color:var(--text2);font-size:10px;white-space:nowrap">payload overrides this</span>'
        + '</div>'

        + '<div class="form-label" id="b_cdp_label">CDP endpoint</div>'
        + '<input class="form-input" id="b_cdp" value="' + escHtml(b.cdp) + '" placeholder="ws://127.0.0.1:9222/devtools/browser/...">'

        + '<div class="form-label" id="b_preset_label">Preset</div>'
        + '<div id="b_preset_wrap">'
        +   '<select class="form-input" id="b_preset" onchange="applyBrowserPreset()">'
        +   '<option value="">— manual —</option>'
        +   Object.keys(BROWSER_PRESETS).map(function(k) {
                return '<option value="' + k + '">' + BROWSER_PRESETS[k].title + '</option>';
            }).join('')
        +   '</select>'
        + '</div>'

        + '<div class="form-label" id="b_method_label">Start method</div>'
        + '<select class="form-input" id="b_method" onchange="browserSyncRows()">'
        + ['GET','POST'].map(function(m) { return '<option' + (b.api.method === m ? ' selected' : '') + '>' + m + '</option>'; }).join('')
        + '</select>'

        + '<div class="form-label" id="b_url_label">Start URL</div>'
        + '<input class="form-input" id="b_url" value="' + escHtml(b.api.url) + '" placeholder="http://.../start?user_id={profile}">'

        + '<div class="form-label" id="b_body_label">Request body</div>'
        + '<input class="form-input" id="b_body" value="' + escHtml(b.api.body) + '" placeholder="JSON for POST, {profile} is substituted">'

        + '<div class="form-label" id="b_ws_label">Endpoint template</div>'
        + '<input class="form-input" id="b_ws" value="' + escHtml(b.api.ws) + '" placeholder="{data.ws.puppeteer}">'

        + '<div class="form-label" id="b_stop_label">Close URL</div>'
        + '<input class="form-input" id="b_stop" value="' + escHtml(b.api.stopUrl) + '" placeholder="http://.../stop?user_id={profile}">'

        + '<div class="form-label" id="b_close_label">Close after the run</div>'
        + '<div id="b_close_wrap"><input type="checkbox" id="b_close"' + (b.close ? ' checked' : '') + '></div>'

        + '<div class="form-label" id="b_proxy_label">Launch proxy</div>'
        + '<div id="b_proxy_wrap">'
        +   '<select class="form-input" id="b_proxy_source">'
        +   [['payload','From the run payload'],
             ['template','From the template variable "proxy"'],
             ['none','None - the template sets it itself']]
              .map(function(o) { return '<option value="' + o[0] + '"' + (b.proxySource === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('')
        +   '</select>'
        +   '<span style="color:var(--text2);font-size:10px">pick "none" when the template builds its own proxy and writes it back into that variable - otherwise the browser starts on the proxy left over from the previous run</span>'
        + '</div>'

        + '<div class="form-label" id="b_headless_label">Headless</div>'
        + '<div id="b_headless_wrap">'
        +   '<input type="checkbox" id="b_headless"' + (b.headless ? ' checked' : '') + '>'
        +   '<span style="color:var(--text2);font-size:10px;margin-left:6px">off shows the browser window - for watching where a template stops</span>'
        + '</div>';
}

/// Поля зависят от источника: у Patchright их нет вовсе, у CDP только эндпоинт.
function browserSyncRows() {
    var mode = _val('b_mode', 'patchright');
    var api  = mode === 'api';
    var shardx = mode === 'shardx';

    _row('b_profile_label', 'b_profile_wrap', mode === 'zennobrowser' || shardx || api);
    _row('b_cdp_label',     'b_cdp',          mode === 'cdp');
    _row('b_preset_label',  'b_preset_wrap',  api);
    _row('b_method_label',  'b_method',       api);
    _row('b_url_label',     'b_url',          api);
    _row('b_body_label',    'b_body',         api && _val('b_method', 'GET') === 'POST');
    _row('b_ws_label',      'b_ws',           api);
    _row('b_stop_label',    'b_stop',         api);
    _row('b_close_label',   'b_close_wrap',   api || shardx);
    _row('b_headless_label', 'b_headless_wrap', mode === 'patchright');
    // Прокси на старт отдаём только своему браузеру: внешние поднимают его не мы.
    _row('b_proxy_label',    'b_proxy_wrap',    mode === 'patchright');
}

function applyBrowserPreset() {
    var preset = BROWSER_PRESETS[_val('b_preset', '')];
    if (!preset) return;
    document.getElementById('b_method').value = preset.method;
    document.getElementById('b_url').value    = preset.url;
    document.getElementById('b_ws').value     = preset.ws;
    document.getElementById('b_stop').value   = preset.stopUrl;
    browserSyncRows();
}

/// Форма → JSON для колонки browser_json.
function collectBrowser() {
    return {
        mode:    _val('b_mode', 'patchright'),
        profile: _val('b_profile', ''),
        cdp:     (_val('b_cdp', '') || '').trim(),
        close:   !!(document.getElementById('b_close') || { checked: true }).checked,
        headless: !!(document.getElementById('b_headless') || { checked: true }).checked,
        proxySource: _val('b_proxy_source', 'payload'),
        api: {
            method:     _val('b_method', 'GET'),
            url:        (_val('b_url', '') || '').trim(),
            body:       (_val('b_body', '') || '').trim(),
            ws:         (_val('b_ws', '') || '').trim(),
            stopMethod: 'GET',
            stopUrl:    (_val('b_stop', '') || '').trim()
        }
    };
}

// ── Schedule tab ──────────────────────────────────────────────────────────────
//
// Три режима: расписания нет, модель планировщика ZennoPoster, сырой cron.
// ZP-часть повторяет шесть блоков оригинала: как выполнять, начать,
// сколько делать, когда повторять, как повторять, завершить.

var WEEKDAY_NAMES = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

function zpDefaults() {
    return {
        how:       'daily',
        weekdays:  [],
        monthdays: '',
        start:     { mode: 'now',   at: '' },
        attempts:  { min: 1, max: 1, resetSuccess: false },
        windows:   [],
        repeat:    { mode: 'pause', min: 10, max: 10 },
        end:       { mode: 'never', at: '', min: 1, max: 1 },
    };
}

function zpFromSaved(s) {
    var d = zpDefaults();
    if (!s.schedule_json) return d;
    try {
        var p = JSON.parse(s.schedule_json);
        return {
            how:       p.how       || d.how,
            weekdays:  p.weekdays  || d.weekdays,
            monthdays: p.monthdays || d.monthdays,
            start:     Object.assign(d.start,    p.start    || {}),
            attempts:  Object.assign(d.attempts, p.attempts || {}),
            windows:   p.windows   || d.windows,
            repeat:    Object.assign(d.repeat,   p.repeat   || {}),
            end:       Object.assign(d.end,      p.end      || {}),
        };
    } catch (e) { return d; }
}

var _zp = zpDefaults();

function renderSchedule(s, target) {
    var mode = s.schedule_mode || 'off';
    _zp = zpFromSaved(s);

    target.innerHTML =
        '<div class="form-grid">'
        + '<div class="form-label">Mode</div>'
        + '<input type="hidden" id="f_schedule_mode" value="' + escHtml(mode) + '">'
        + '<div class="schedule-mode-switch" role="group" aria-label="Schedule mode">'
        + [['off', 'Disabled'], ['zp', 'ZP style'], ['cron', 'Cron']].map(function(option) {
            return '<button type="button" data-mode="' + option[0] + '" aria-pressed="' + (mode === option[0])
                + '" onclick="onScheduleModeChange(\'' + option[0] + '\')">' + option[1] + '</button>';
          }).join('')
        + '</div>'
        + '</div>'
        + '<div id="scheduleBody"></div>';

    renderScheduleBody(s, mode);
}

function onScheduleModeChange(mode) {
    var input = document.getElementById('f_schedule_mode');
    if (input.value === mode) return;
    input.value = mode;
    document.querySelectorAll('.schedule-mode-switch:not(.schedule-choices) button').forEach(function(button) {
        button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
    });
    captureTaskDraft();
    formDirty = true;
    var s = taskDraft || {};
    _zp = zpFromSaved(s);
    renderScheduleBody(s, document.getElementById('f_schedule_mode').value);
}

function renderScheduleBody(s, mode) {
    var box = document.getElementById('scheduleBody');
    if (!box) return;

    if (mode === 'off') {
        box.innerHTML = '<div class="empty-state" style="padding:18px 4px;">No schedule — the task runs only from the Run button.</div>'
                      + scheduleActionsHtml(s, false);
        return;
    }
    if (mode === 'cron') {
        box.innerHTML = '<div class="form-grid">'
            + '<div class="form-label">Cron</div>'
            + '<div class="trigger-row"><input class="form-input" id="f_cron" value="' + escHtml(s.cron || '') + '" placeholder="0 * * * *"><span style="color:var(--text2);font-size:10px;white-space:nowrap">min h dom mon dow</span></div>'
            + '</div>'
            + previewBoxHtml()
            + scheduleActionsHtml(s, true);
        return;
    }

    box.innerHTML = zpFormHtml(s) + previewBoxHtml() + scheduleActionsHtml(s, true);
    zpSyncRows();
}

function scheduleActionsHtml(s, withToggle) {
    var enabled = s.enabled !== 'false';
    return '<div class="form-grid">'
        + (withToggle
            ? '<div class="form-label">Is Active</div>'
              + '<div class="toggle2 schedule-status-toggle">'
              + '<input type="checkbox" id="f_enabled" aria-label="Is Active"' + (enabled ? ' checked' : '') + '>'
              + '<span class="slider" aria-hidden="true"></span>'
              + '<span class="t2-label inactive">Inactive</span>'
              + '<span class="t2-label active">Active</span>'
              + '</div>'
            : '')
        + '<div class="form-actions">'
        + (withToggle ? '<button class="btn" aria-controls="schedulePreview" aria-expanded="false" onclick="previewSchedule(this)">Preview</button>' : '')
        + (s.id ? '<span id="executionSaveState" role="status" aria-live="polite"></span>'
            : '<button class="btn primary bulk-save" onclick="saveSchedule()">Create task</button>')
        + '</div>'
        + '</div>';
}

function previewBoxHtml() {
    return '<div id="schedulePreview" style="margin:6px 0;font-size:10px;color:var(--text2);"></div>';
}

function scheduleChoicesHtml(id, label, value, options) {
    return '<div class="schedule-mode-switch schedule-choices" id="' + id + '_choices" role="group" aria-label="' + label + '">'
        + '<input type="hidden" id="' + id + '" value="' + escHtml(value) + '">'
        + options.map(function(option) {
            return '<button type="button" data-value="' + option[0] + '" aria-pressed="' + (value === option[0])
                + '" onclick="selectScheduleChoice(this)">' + option[1] + '</button>';
          }).join('') + '</div>';
}

function selectScheduleChoice(button) {
    var group = button.parentElement;
    var input = group.querySelector('input');
    if (input.value === button.dataset.value) return;
    input.value = button.dataset.value;
    group.querySelectorAll('button').forEach(function(option) {
        option.setAttribute('aria-pressed', String(option === button));
    });
    zpSyncRows();
    markTaskDirty();
}

function zpFormHtml(s) {
    var z = _zp;
    return '<div class="form-grid">'
        + '<div class="form-label">Frequency</div>'
        + scheduleChoicesHtml('z_how', 'Frequency', z.how, [['once','Once'],['daily','Every day'],['weekly','Every week'],['monthly','Every month']])
        + '<div class="form-label" id="z_weekdays_label">Weekdays</div>'
        + '<div id="z_weekdays_wrap"><div style="display:flex;gap:4px;flex-wrap:wrap" id="z_weekdays">'
        + WEEKDAY_NAMES.map(function(d, i) {
            return '<div class="wd-btn' + (z.weekdays.indexOf(i) >= 0 ? ' wd-on' : '') + '" data-bit="' + i + '" onclick="this.classList.toggle(\'wd-on\')">' + d + '</div>';
          }).join('')
        + '</div></div>'
        + '<div class="form-label" id="z_monthdays_label">Days of month</div>'
        + '<input class="form-input" id="z_monthdays" value="' + escHtml(z.monthdays) + '" placeholder="1-5, 10, 20">'

        + '<div class="form-label">Begins</div>'
        + scheduleChoicesHtml('z_start_mode', 'Begins', z.start.mode, [['now','Right away'],['date','On a date']])
        + '<div class="form-label" id="z_start_at_label">Date and time</div>'
        + '<input class="form-input" id="z_start_at" type="datetime-local" value="' + escHtml(z.start.at || '') + '">'

        + '<div class="form-label">Attempts per run</div>'
        + rangeInputsHtml('z_attempts', z.attempts.min, z.attempts.max)

        + '<div class="form-label" id="z_windows_label">Time windows</div>'
        + '<div id="z_windows_wrap">'
        +   '<div id="z_windows"></div>'
        +   '<button class="btn sm" onclick="zpAddWindow()">+ Add a window</button>'
        +   '<span class="window-hint">Around the clock</span>'
        + '</div>'

        + '<div class="form-label" id="z_repeat_label">Repeat mode</div>'
        + scheduleChoicesHtml('z_repeat_mode', 'Repeat mode', z.repeat.mode, [['back_to_back','Back to back'],['pause','With a pause'],['regular','Fixed rate'],['spread','Spread over window']])
        + '<div class="form-label" id="z_repeat_min_label" title="0.5 minutes = 30 seconds in With a pause mode">Minutes</div>'
        + rangeInputsHtml('z_repeat', z.repeat.min, z.repeat.max)

        + '<div class="form-label" id="z_end_label">Finish</div>'
        + scheduleChoicesHtml('z_end_mode', 'Finish', z.end.mode, [['never','Never'],['date','On a date'],['count','After N repeats']])
        + '<div class="form-label" id="z_end_at_label">Date and time</div>'
        + '<input class="form-input" id="z_end_at" type="datetime-local" value="' + escHtml(z.end.at || '') + '">'
        + '<div class="form-label" id="z_end_count_label">Repeats</div>'
        + rangeInputsHtml('z_end_count', z.end.min, z.end.max)
        + '</div>';
}

/// «Точное число или диапазон» — в ZP это одна строка с двумя полями.
function rangeInputsHtml(prefix, min, max) {
    return '<div id="' + prefix + '_wrap" style="display:flex;gap:4px;align-items:center;">'
        + '<input class="form-input" id="' + prefix + '_min" type="number" min="1" value="' + escHtml(String(min ?? 1)) + '" style="width:70px">'
        + '<span style="color:var(--text2);font-size:10px;">to</span>'
        + '<input class="form-input" id="' + prefix + '_max" type="number" min="1" value="' + escHtml(String(max ?? min ?? 1)) + '" style="width:70px">'
        + '</div>';
}

/// Показ строк по выбранным режимам: при «Один раз» блоки 4–6 в ZP недоступны.
function zpSyncRows() {
    var how    = _val('z_how', 'daily');
    var repeat = _val('z_repeat_mode', 'pause');
    var end    = _val('z_end_mode', 'never');
    var start  = _val('z_start_mode', 'now');
    var once   = how === 'once';

    _row('z_weekdays_label',  'z_weekdays_wrap',  how === 'weekly');
    _row('z_monthdays_label', 'z_monthdays',      how === 'monthly');
    _row('z_start_at_label',  'z_start_at',       start === 'date');

    _show('z_windows_section', !once);
    _row('z_windows_label',   'z_windows_wrap',   !once);

    _show('z_repeat_section', !once);
    _row('z_repeat_label',    'z_repeat_mode_choices', !once);
    _row('z_repeat_min_label','z_repeat_wrap',    !once && (repeat === 'pause' || repeat === 'regular'));
    ['z_repeat_min', 'z_repeat_max'].forEach(function(id) {
        var input = document.getElementById(id);
        input.min = repeat === 'pause' ? '0.01' : '1';
        input.step = repeat === 'pause' ? 'any' : '1';
        input.required = !once && repeat === 'pause';
    });

    _show('z_end_section',    !once);
    _row('z_end_label',       'z_end_mode_choices', !once);
    _row('z_end_at_label',    'z_end_at',         !once && end === 'date');
    _row('z_end_count_label', 'z_end_count_wrap', !once && end === 'count');

    zpRenderWindows();
}

function _val(id, fallback) { var el = document.getElementById(id); return el ? el.value : fallback; }
function _show(id, on)      { var el = document.getElementById(id); if (el) el.style.display = on ? '' : 'none'; }
function _row(labelId, fieldId, on) { _show(labelId, on); _show(fieldId, on); }

function zpRenderWindows() {
    var box = document.getElementById('z_windows');
    if (!box) return;
    box.innerHTML = _zp.windows.map(function(w, i) {
        return '<div style="display:flex;gap:4px;align-items:center;margin-bottom:3px;">'
            + '<input class="form-input" type="time" value="' + escHtml(w.from || '') + '" onchange="zpSetWindow(' + i + ',\'from\',this.value)" style="width:96px">'
            + '<span style="color:var(--text2);font-size:10px;">–</span>'
            + '<input class="form-input" type="time" value="' + escHtml(w.to || '') + '" onchange="zpSetWindow(' + i + ',\'to\',this.value)" style="width:96px">'
            + '<button class="btn sm danger" onclick="zpRemoveWindow(' + i + ')" style="padding:2px 7px;">✕</button>'
            + '</div>';
    }).join('');
}

function zpAddWindow()  { _zp.windows.push({ from: '09:00', to: '18:00' }); zpRenderWindows(); markTaskDirty(); }
function zpRemoveWindow(i) { _zp.windows.splice(i, 1); zpRenderWindows(); markTaskDirty(); }
function zpSetWindow(i, key, val) { if (_zp.windows[i]) _zp.windows[i][key] = val; }

/// Форма → JSON для колонки schedule_json.
function collectZp() {
    var repeatMode = _val('z_repeat_mode', 'pause');
    var readRepeat = repeatMode === 'pause' ? _decimal : _num;
    var weekdays = [];
    document.querySelectorAll('#z_weekdays .wd-btn.wd-on').forEach(function(b) {
        weekdays.push(parseInt(b.getAttribute('data-bit')));
    });
    return {
        how:       _val('z_how', 'daily'),
        weekdays:  weekdays,
        monthdays: _val('z_monthdays', ''),
        start:     { mode: _val('z_start_mode', 'now'), at: _val('z_start_at', '') },
        attempts:  {
            min: _num('z_attempts_min', 1),
            max: _num('z_attempts_max', 1),
        },
        windows:   _zp.windows.filter(function(w) { return w.from && w.to; }),
        repeat:    { mode: repeatMode, min: readRepeat('z_repeat_min', 10), max: readRepeat('z_repeat_max', 10) },
        end:       { mode: _val('z_end_mode', 'never'), at: _val('z_end_at', ''), min: _num('z_end_count_min', 1), max: _num('z_end_count_max', 1) },
    };
}

function _decimal(id, fallback) {
    var el = document.getElementById(id);
    return el ? el.valueAsNumber : fallback;
}

function _num(id, fallback) {
    var el = document.getElementById(id);
    var n  = el ? parseInt(el.value) : NaN;
    return isNaN(n) ? fallback : n;
}

/// Предпросмотр ближайших запусков — заодно проверяет настройки:
/// пока сервер возвращает ошибки, расписание считается невалидным.
async function previewSchedule(button) {
    var box  = document.getElementById('schedulePreview');
    var mode = _val('f_schedule_mode', 'off');
    if (!box || mode === 'off') return;
    const request = box._previewRequest = (box._previewRequest || 0) + 1;
    const close = !!box.textContent;
    button?.setAttribute('aria-expanded',String(!close));
    if (close) { box.replaceChildren(); return; }

    box.textContent = 'calculating...';
    var body = mode === 'cron'
        ? { mode: 'cron', cron: _val('f_cron', '') }
        : { mode: 'zp',   schedule_json: JSON.stringify(collectZp()) };

    try {
        var res  = await taskerFetch('/tasker/schedule-preview', {
            method:  'POST',
            headers: { 'Content-Type': 'application/json' },
            body:    JSON.stringify(body),
        });
        var data = await res.json();
        if (box._previewRequest !== request) return;
        if (!data.ok) {
            box.innerHTML = '<span style="color:var(--red)">' + (data.errors || []).map(escHtml).join('<br>') + '</span>';
            return;
        }
        if (!data.times || data.times.length === 0) {
            box.innerHTML = '<span style="color:var(--red)">No upcoming runs — check the settings</span>';
            return;
        }
        box.innerHTML = 'Upcoming runs (UTC):<br>' + data.times.map(escHtml).join('<br>');
    } catch (e) {
        if (box._previewRequest === request) box.textContent = e.message;
    }
}

// ── Output tab ────────────────────────────────────────────────────────────────

function renderOutput(s) {
    // output is now in bottom panel, nothing to render in detailBody for output
    // kept for compat - unused
}

function renderOutputLines(text) {
    if (!text || !text.trim()) return '<div class="out-line empty">(no output yet)</div>';
    return text.replace(/\\n/g, '\n').split('\n')
               .map(function(line) { return LogLine.build({ line: line }); })
               .join('');
}

// ── Output box (bottom panel) ─────────────────────────────────────────────────

function _getOutputBox()  { return document.getElementById('outputBox'); }
function _getLiveBadge()  { return document.getElementById('liveBadgeBottom'); }

var _outputAutoScroll = true;
var _pausedOutput = [];

function setOutputAutoScroll(on) {
    _outputAutoScroll = !!on;
    _PS.save({ outputAutoScroll: _outputAutoScroll });
    if (_outputAutoScroll && window.TaskerBridge && window.TaskerBridge.remote() && window.RemoteOutput)
        window.RemoteOutput.resume();
    var box = _getOutputBox();
    if (_outputAutoScroll && box) {
        var pending = _pausedOutput;
        _pausedOutput = [];
        if (pending.length) {
            var empty = box.querySelector('.out-line.empty');
            if (empty) empty.remove();
            pending.forEach(function(d) { _putOutputLine(box, d); });
        }
        _flushOutput();
        box.scrollTop = box.scrollHeight;
    }
}

// ── Бейдж LIVE ────────────────────────────────────────────────────────────────
// Бейдж утверждает «прогон идёт прямо сейчас», поэтому источник для него один —
// список живых инстансов задачи. Событие в канале вывода таким источником быть
// не может: при подписке сервер повторяет накопленный лог, и строка, написанная
// час назад, зажигала бейдж на задаче, которая давно не работает.

function _setLive(on) {
    var badge = _getLiveBadge();
    if (badge) badge.style.display = on ? 'inline-block' : 'none';
}

function stopLiveWatch() {
    if (_livePoll) { clearInterval(_livePoll); _livePoll = null; }
    _liveId = '';
}

function startLiveWatch(id) {
    stopLiveWatch();
    if (!id || id === '__new__') { _setLive(false); return; }
    _liveId = id;
    _setLive(false);
    checkLive();
    _livePoll = setInterval(checkLive, 3000);
}

// Ответ пришёл после переключения задачи — он уже не про ту, что на экране.
function checkLive() {
    var id = _liveId;
    if (!id) return;
    taskerFetch('/tasker/instances?id=' + encodeURIComponent(id))
        .then(function(r) { return r.json(); })
        .then(function(list) {
            if (_liveId !== id) return;
            _setLive(!!(list && list.length));
        })
        .catch(function() {});
}

// Строки вывода приходят десятками в секунду, а запрос нужен один:
// все строки за секунду сводятся в один checkLive в её конце.
var _liveSoon = null;

function _checkLiveSoon() {
    if (_liveSoon) return;
    _liveSoon = setTimeout(function() { _liveSoon = null; checkLive(); }, 1000);
}

// ── Нити и фильтры вывода ─────────────────────────────────────────────────────
// Пять параллельных нитей пишут в одно окно, поэтому у каждой свой цвет,
// бейдж с началом runId и чип в шапке для изоляции.

var _runsSeen  = {};
var _runFilter = null;
var _outputTaskId = null;

// «Подряд» на пяти нитях рождает новый runId каждые несколько секунд, поэтому
// в шапке живут только последние чипы: старые нити всё равно уже завершились.
var RUN_CHIP_LIMIT = 12;

function _resetRuns(keepFilter) {
    var selectedRun = keepFilter ? _runFilter : null;
    _runsSeen  = {};
    _runFilter = selectedRun;
    var chips = document.getElementById('runChips');
    if (chips) chips.innerHTML = '';
    var box = _getOutputBox();
    if (box) box.classList.remove('multi-run');
    if (selectedRun) _noteRun(selectedRun);
}

function _noteRun(run) {
    if (!run || _runsSeen[run]) return;
    _runsSeen[run] = true;

    var chips = document.getElementById('runChips');
    if (chips) {
        var chip = document.createElement('button');
        chip.className   = 'run-chip';
        chip.classList.toggle('on', run === _runFilter);
        chip.textContent = run.slice(0, 4);
        chip.title       = 'Only thread ' + run;
        chip.setAttribute('data-run', run);
        chip.style.setProperty('--ll-h', LogLine.hue(run));
        chip.onclick = function () { toggleRunFilter(run); };
        chips.appendChild(chip);
        _trimRunChips(chips);
        chips.scrollLeft = chips.scrollWidth;
    }

    // Бейдж нити нужен, только когда нитей действительно несколько.
    var box = _getOutputBox();
    if (box && Object.keys(_runsSeen).length > 1) box.classList.add('multi-run');
}

/// Выкинуть самые старые чипы, сохранив выбранную нить.
function _trimRunChips(chips) {
    while (chips.children.length > RUN_CHIP_LIMIT) {
        var oldest = Array.prototype.find.call(chips.children, function(c) {
            return c.getAttribute('data-run') !== _runFilter;
        });
        if (!oldest) break;
        chips.removeChild(oldest);
    }
}

function toggleRunFilter(run) {
    _runFilter = (_runFilter === run) ? null : run;
    var chips = document.getElementById('runChips');
    if (chips) Array.prototype.forEach.call(chips.children, function (c) {
        c.classList.toggle('on', c.getAttribute('data-run') === _runFilter);
    });
    var box = _getOutputBox();
    if (!box) return;
    Array.prototype.forEach.call(box.querySelectorAll('.out-line'), function (el) {
        el.classList.toggle('ll-muted', !!_runFilter && el.getAttribute('data-run') !== _runFilter);
    });
}

function setOutputLevel(v) {
    var box = _getOutputBox();
    if (!box) return;
    box.classList.remove('lvl-warn', 'lvl-err');
    if (v === 'warn') box.classList.add('lvl-warn');
    if (v === 'err')  box.classList.add('lvl-err');
}

/// Дописать строку в окно с учётом активного фильтра по нити.
function _appendLine(box, d) {
    _noteRun(d.run);
    box.insertAdjacentHTML('beforeend', LogLine.build(d));
    var el = box.lastElementChild;
    if (_runFilter && el && el.getAttribute('data-run') !== _runFilter) el.classList.add('ll-muted');
    _trimOutput(box);
    return el;
}

// Окно держит только хвост: на долгом прогоне десятки тысяч строк в DOM
// тормозят каждую вставку.
var OUTPUT_LINE_LIMIT = 3000;

function _trimOutput(box) {
    var extra = box.children.length - OUTPUT_LINE_LIMIT;
    while (extra-- > 0) box.removeChild(box.firstElementChild);
}

// streamFirst: история не затирает строки, которые поток успел прислать раньше
// неё. Без этого пустая история, пришедшая позже, стирала весь буфер прогона.
function loadOutput(id, streamFirst) {
    if (window.TaskerBridge && window.TaskerBridge.remote()) {
        if (!streamFirst && window.RemoteOutput) window.RemoteOutput.load(id);
        return;
    }
    // load last saved output from DB into bottom box
    taskerFetch('/tasker/output?id=' + encodeURIComponent(id))
        .then(function(r) { return r.json(); })
        .then(function(data) {
            var box = _getOutputBox();
            if (!box || selectedId !== id) return;
            if (streamFirst && box.querySelector('.out-line:not(.empty)')) return;
            if (!_outputAutoScroll && box.querySelector('.out-line:not(.empty)')) return;
            // История из БД приходит без разбивки по нитям: только текст строк.
            if (_runFilter) return;
            _resetRuns();
            var text = data.output || '';
            if (!text.trim()) {
                box.innerHTML = '<div class="out-line empty">(no output yet)</div>';
            } else {
                box.innerHTML = renderOutputLines(text);
                _trimOutput(box);
                if (_outputAutoScroll) box.scrollTop = box.scrollHeight;
            }
        }).catch(function() {});
}

function reloadOutput() {
    if (selectedId && selectedId !== '__new__') loadOutput(selectedId);
}

// Строки из канала вывода копятся и разбираются пачкой раз в 50 мс. По одной выходило
// дорого: каждая читала scrollHeight и заставляла пересчитать раскладку окна,
// а при открытии задачи сервер присылает весь накопленный буфер разом —
// 207 строк на готовом окне в ~1200 строк занимали главный поток на 3,9 с.
var _outQueue = [];
var _outFrame = 0;

function _dropOutputQueue() {
    _outQueue = [];
    _pausedOutput = [];
    if (_outFrame) { clearTimeout(_outFrame); _outFrame = 0; }
}

function _flushOutput() {
    _outFrame = 0;
    var batch = _outQueue;
    _outQueue = [];
    var box = _getOutputBox();
    if (!box || !batch.length) return;

    var empty = box.querySelector('.out-line.empty');
    if (empty && _outputAutoScroll) empty.remove();
    var atBottom = _outputAutoScroll && box.scrollHeight - box.scrollTop - box.clientHeight < 40;

    batch.forEach(function(d) {
        try { _putOutputLine(box, d); } catch (err) {}
    });
    if (atBottom) box.scrollTop = box.scrollHeight;
}

// Прогресс-строка одной нити перерисовывается на месте, а не копится.
function _progressPrefix(s) { return s.replace(/[\d%\[\]]+.*$/, '').trim(); }

function _putOutputLine(box, d) {
    // Freeze the displayed snapshot, including clears and progress replacements.
    // Keep a bounded live tail to display when following is enabled again.
    if (!_outputAutoScroll) {
        if (d.clear) _pausedOutput = [];
        _pausedOutput.push(d);
        if (_pausedOutput.length > OUTPUT_LINE_LIMIT) {
            _pausedOutput.splice(0, _pausedOutput.length - OUTPUT_LINE_LIMIT);
            _pausedOutput[0] = Object.assign({}, _pausedOutput[0], { clear: true });
        }
        return;
    }
    if (d.clear) { box.innerHTML = ''; _resetRuns(true); }
    var plain    = LogLine.plain(d.line || '');
    var last     = box.lastElementChild;
    var lastSpan = last ? last.querySelector('.out-line-text') : null;
    var lastText = lastSpan ? lastSpan.textContent : '';
    var sameProgress = last && last.classList.contains('out-line') && !last.classList.contains('empty')
        && (last.getAttribute('data-run') || '') === (d.run || '')
        && _progressPrefix(plain).length > 3
        && _progressPrefix(plain) === _progressPrefix(lastText);

    if (last && (d.replace_last || sameProgress)) {
        _noteRun(d.run);
        last.outerHTML = LogLine.build(d);
        var replacement = box.lastElementChild;
        if (_runFilter && replacement && replacement.getAttribute('data-run') !== _runFilter)
            replacement.classList.add('ll-muted');
    } else {
        _appendLine(box, d);
    }
}

function startSseOutput(id) {
    if (window.TaskerBridge && window.TaskerBridge.remote()) { if (window.RemoteOutput) window.RemoteOutput.setTask(id); return; }
    if (_sseOutput) { _sseOutput.close(); _sseOutput = null; }
    _dropOutputQueue();
    _resetRuns(_outputTaskId === id);
    _outputTaskId = id;
    startLiveWatch(id);

    var context=_taskerContext();
    var source = _sseOutput = new EventSource('/tasker/output/stream?id=' + encodeURIComponent(id));

    _sseOutput.addEventListener('output', function(e) {
        if(!_taskerCurrent(context)||_sseOutput!==source||selectedId!==id)return;
        var d;
        try { d = JSON.parse(e.data); } catch (err) { return; }
        if (d.done) { _setLive(false); return; }
        _outQueue.push(d);
        // В фоновой вкладке таймер срабатывает редко: держим не больше, чем окно покажет.
        if (_outQueue.length > OUTPUT_LINE_LIMIT) _outQueue.splice(0, _outQueue.length - OUTPUT_LINE_LIMIT);
        if (!_outFrame) _outFrame = setTimeout(_flushOutput, 50);
        // Живая строка — повод не ждать очередного тика опроса.
        if (!d.replay) _checkLiveSoon();
    });

    _sseOutput.addEventListener('done', function() {
        if(!_taskerCurrent(context)||_sseOutput!==source)return;
        _setLive(false);
        _sseOutput.close(); _sseOutput = null;
    });

    // Оборвалась подписка, а не прогон: гасить бейдж здесь нельзя, опрос сам
    // увидит, работает задача или нет.
    _sseOutput.onerror = function() {
        source.close();if(_sseOutput===source)_sseOutput = null;
    };
}

async function clearOutputBottom() {
    if (!selectedId || selectedId === '__new__') return;
    await taskerFetch('/tasker/clear-output', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ id: selectedId })
    });
    var box = _getOutputBox();
    if (box) box.innerHTML = '<div class="out-line empty">(no output yet)</div>';
    _resetRuns();
    var s = schedules.find(function(x) { return x.id === selectedId; });
    if (s) s.last_output = '';
}

function clearOutputPoll() {
    if (outputPoll)  { clearTimeout(outputPoll); outputPoll = null; }
    if (_sseOutput)  { _sseOutput.close(); _sseOutput = null; }
    stopLiveWatch();
}

// ── Log / HTTP panels ─────────────────────────────────────────────────────────

async function loadHttp() {
    if (!curTaskId) return;
    var method = document.getElementById('httpMethod').value;
    var status = document.getElementById('httpStatus').value;
    var urlFlt = document.getElementById('httpUrl').value;
    var limit  = document.getElementById('httpLimit').value || 50;
    // Трафик лежит в trafficLog.jsonl; фильтры метода, статуса и URL — на клиенте,
    // эндпоинт знает только project и task_id.
    var url = '/traffic?tail=' + limit + '&task_id=' + encodeURIComponent(curTaskId);
    try {
        var res  = await taskerFetch(url, { cache: 'no-store' });
        var text = await res.text();
        var el   = document.getElementById('httpScroll');
        var page;
        try { page = JSON.parse(text); }
        catch (err) { el.innerHTML = '<div class="log-empty">HTTP ' + res.status + ', not JSON: ' + escHtml(text.trim().slice(0, 200) || '(empty body)') + '</div>'; return; }
        if (!res.ok || page.error) { el.innerHTML = '<div class="log-empty">' + escHtml(page.error || ('HTTP ' + res.status)) + '</div>'; return; }

        var data = Array.isArray(page.entries) ? page.entries : [];
        if (method) data = data.filter(function(r) { return r.method === method; });
        if (status) data = data.filter(function(r) { return String(r.statusCode == null ? '' : r.statusCode).indexOf(status) === 0; });
        if (urlFlt) data = data.filter(function(r) { return String(r.url || '').toLowerCase().indexOf(urlFlt.toLowerCase()) !== -1; });
        if (!data.length) { el.innerHTML = '<div class="log-empty">No traffic</div>'; return; }
        el.innerHTML = data.map(function(row) {
            var sc  = row.statusCode || 0;
            var cls = sc >= 500 ? 's5xx' : sc >= 400 ? 's4xx' : 's2xx';
            var host = '';
            try { host = new URL(row.url || '').host; } catch(e) { host = row.url || ''; }
            var dur = row.durationMs != null ? row.durationMs + 'ms' : '';
            return '<div class="http-row">'
                + '<span class="http-method">' + escHtml(row.method || '') + '</span>'
                + '<span class="http-status ' + cls + '">' + sc + '</span>'
                + '<span class="http-url" title="' + escHtml(row.url||'') + '">' + escHtml(host) + '</span>'
                + '<span class="http-dur">' + escHtml(dur) + '</span>'
                + '</div>';
        }).join('');
        el.scrollTop = el.scrollHeight;
    } catch(e) {}
}

// ── CRUD ──────────────────────────────────────────────────────────────────────

async function openInTerminal(id) {
    try {
        var res  = await taskerFetch('/tasker/open-terminal?id=' + encodeURIComponent(id));
        var data = await res.json();
        if (!data.ok) Dialog.error(data.error || 'Cannot open terminal');
    } catch(e) { Dialog.error(e.message); }
}

// Capture mounted fields only; values from other tabs remain in the draft.
function collectScheduleFields(prev) {
    var payload = {};

    if (document.getElementById('f_name')) {
        var venvEl       = document.getElementById('f_use_venv');
        payload.name        = document.getElementById('f_name').value.trim();
        payload.executor    = document.getElementById('f_executor').value;
        payload.script_path = document.getElementById('f_script_path').value.trim();
        payload.use_venv    = venvEl ? (venvEl.checked ? 'true' : 'false') : (prev.use_venv || 'false');

        // У npm поля Arguments нет: их пишет выпадашка скриптов проекта.
        var argsEl = document.getElementById('f_args');
        if (argsEl && argsEl.style.display !== 'none') payload.args = argsEl.value.trim();

        // Браузер настраивается только у xml; у прочих экзекуторов колонку не трогаем.
        if (document.getElementById('b_mode')) payload.browser_json = JSON.stringify(collectBrowser());
    }

    var maxThreadsEl = document.getElementById('f_max_threads');
    if (maxThreadsEl) {
        payload.on_overlap  = document.getElementById('f_on_overlap').value;
        payload.max_threads = maxThreadsEl.value;
        var timeoutEl = document.getElementById('f_timeout_seconds');
        payload.timeout_seconds = timeoutEl ? (parseInt(timeoutEl.value, 10) > 0 ? String(parseInt(timeoutEl.value, 10)) : '0')
                                            : (prev.timeout_seconds || '0');
    }
    var modeEl = document.getElementById('f_schedule_mode');
    if (modeEl) {
        var mode = modeEl.value;
        payload.schedule_mode = mode;
        if (document.getElementById('f_cron')) payload.cron = _val('f_cron', '');
        if (document.getElementById('z_how')) payload.schedule_json = JSON.stringify(collectZp());
        var enabledEl = document.getElementById('f_enabled');
        payload.enabled = mode === 'off' || (enabledEl && !enabledEl.checked) ? 'false' : 'true';
    }
    return payload;
}

function bindDetailSave(editor, task, read, previous) {
    if (!editor || !task.id || selectedId === '__new__') return;
    const state = previous?.id === task.id && _taskerCurrent(previous.context) ? previous :
        {id:task.id, context:_taskerContext(), revision:task._revision, baseline:read()};
    state.read = read;
    state.editor = editor;
    editor._detailSave = state;
}

function saveDetailChanges(editor) {
    const state = editor?._detailSave;
    if (!state) return saveExecutionChanges(editor);
    if (!editor.isConnected || state.id !== selectedId || !_taskerCurrent(state.context)) return;
    if (state.pending) { state.again = true; return state.pending; }
    const status = message => {
        const label = state.editor.querySelector('[data-save-state]');
        if (label) label.textContent = message;
    };
    let fields;
    try { fields = state.read(); }
    catch (e) { status('Not saved'); Dialog.error(e.message); return Promise.resolve(false); }
    const changes = executionChanges(fields,state.baseline);
    if (!Object.keys(changes).length) {
        formDirty = false;
        return;
    }
    status('Saving…');
    state.pending = persistDetailChanges(state,fields,changes).then(() => {
        state.baseline = fields;
        if (!state.editor.isConnected || !_taskerCurrent(state.context) || selectedId!==state.id) return true;
        formDirty = Object.keys(executionChanges(state.read(),fields)).length > 0;
        if (!formDirty) taskDraft = null;
        status(formDirty ? '' : 'Saved');
        setTimeout(()=>{ if (!state.pending) status(''); },1800);
        return true;
    }).catch(error => {
        status('Not saved');
        Dialog.error(error.message);
        return false;
    }).then(ok => {
        state.pending = null;
        const again = state.again;
        state.again = false;
        if (ok && again) return saveDetailChanges(state.editor) ?? true;
        return ok;
    });
    return state.pending;
}

async function persistDetailChanges(state,fields,changes) {
    if (state.editor.id !== 'settingsForm') {
        const result = await persistPayload(fields,state.revision);
        if (!result?.ok) throw Error(result?.error || 'Could not save payload');
        if (result._revision) state.revision = result._revision;
        return;
    }
    const targets = _selectedList().map(t=>({...t}));
    if (!targets.length || targets[0].id !== state.id) throw Error('Task selection changed');
    for (const target of targets) {
        if (!_taskerCurrent(state.context)) throw Error('Node changed');
        const patch = {...changes};
        if (target.id !== state.id) delete patch.name;
        if (!Object.keys(patch).length) continue;
        if ('executor' in patch && (patch.executor === 'bas' || target.executor === 'bas')) {
            Object.assign(patch,{payload_schema:'[]',payload_values:'{}',args:fields.args || ''});
        }
        if ('script_path' in patch && (patch.executor || target.executor)==='bas') patch.payload_values='{}';
        const payload = _bulkPayload(target,patch);
        if (target.id===state.id && state.revision) payload._revision=state.revision;
        const result = await _postSave(payload);
        if (!result.ok) throw Error((target.name || target.id)+': '+(result.error || 'Save failed'));
        if (!_taskerCurrent(state.context)) throw Error('Node changed');
        if (result._revision) payload._revision=result._revision;
        const current = schedules.find(t=>t.id===target.id);
        if (current) Object.assign(current,payload);
        if (target.id===state.id) {
            if (result._revision) state.revision=result._revision;
            if ('script_path' in changes || 'executor' in changes) resetPayloadEditor();
            if (current && selectedId===state.id) showDetailHeader(current);
        }
    }
    Object.assign(_formBaseline,fields);
}

function installTaskAutosave() {
    const area = '.execution-limits, #inlineSchedule, #settingsForm, #payloadEditor, #basPayload';
    const body = document.getElementById('detailBody');
    const currentEditor = () => body.querySelector('#inlineSchedule, #settingsForm, #payloadEditor, #basPayload');
    body.addEventListener('focusout', event => {
        const group = event.target.closest(area);
        if (!group || group.contains(event.relatedTarget)) return;
        const editor = currentEditor();
        // A click on a non-focusable control may temporarily focus the document.
        if (event.relatedTarget) saveDetailChanges(editor);
        else setTimeout(() => {
            if (editor?.isConnected && !group.contains(document.activeElement)) saveDetailChanges(editor);
        }, 0);
    });
    window.addEventListener('blur', () => saveDetailChanges(currentEditor()));
    document.addEventListener('click', async event => {
        const editor = currentEditor();
        if (!(editor?._autosave || editor?._detailSave) || event.target.closest(area) || event.target.closest('#dialogOverlay')) return;
        const pending = saveDetailChanges(editor);
        if (!pending || !event.target.closest('.dtab, #listScroll, .panel-header, #detailActions')) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const target = event.target;
        if (await pending && target.isConnected && editor.isConnected)
            target.dispatchEvent(new MouseEvent('click', event));
    }, true);
}

function executionChanges(fields, baseline) {
    const changes = {};
    for (const [key,value] of Object.entries(fields)) {
        if (value !== baseline[key]) changes[key] = value;
    }
    if ('schedule_mode' in changes) {
        changes.cron = fields.cron || '';
        changes.schedule_json = fields.schedule_json || '';
        changes.enabled = fields.enabled;
    }
    return changes;
}

function saveExecutionChanges(editor) {
    const state = editor?._autosave;
    if (!state || !editor.isConnected || state.id !== selectedId || !_taskerCurrent(state.context)) return;
    if (state.pending) {
        state.flushAgain = true;
        return state.pending;
    }
    if (!formDirty) return;
    const fields = collectScheduleFields(taskDraft || {});
    const changes = executionChanges(fields,state.baseline);
    if (!Object.keys(changes).length) {
        if (!state.settingsDirty) formDirty = false;
        return;
    }
    const grid = editor.closest('.execution-grid');
    for (const input of grid.querySelectorAll('.execution-limits input, #inlineSchedule input')) {
        if (!input.getClientRects().length) continue;
        if (input.type === 'number' || input.id === 'f_cron') input.required = true;
        if (!input.reportValidity()) return Promise.resolve(false);
    }
    const targets = _selectedList().map(t => ({...t}));
    if (!targets.length) return;
    if (state.revision) targets[0]._revision = state.revision;
    state.pending = persistExecutionChanges(editor,state,targets,fields,changes).then(ok => {
        state.pending = null;
        const again = state.flushAgain;
        state.flushAgain = false;
        if (ok && again) return saveExecutionChanges(editor) ?? true;
        return ok;
    });
    return state.pending;
}

async function persistExecutionChanges(editor,state,targets,fields,changes) {
    const status = text => {
        const el = editor.querySelector('#executionSaveState');
        if (el) el.textContent = text;
    };
    status('Saving…');
    try {
        for (const target of targets) {
            if (!_taskerCurrent(state.context)) throw Error('Node changed');
            const payload = _bulkPayload(target,changes);
            const result = await _postSave(payload);
            if (!result.ok) throw Error((target.name || target.id) + ': ' + (result.error || 'Save failed'));
            if (!_taskerCurrent(state.context)) return false;
            if (result._revision) payload._revision = result._revision;
            const current = schedules.find(t=>t.id===target.id);
            if (current) Object.assign(current,payload);
            if (target.id===state.id && result._revision) {
                state.revision = result._revision;
                if (taskDraft?.id===state.id) taskDraft._revision = result._revision;
            }
        }
        if (!editor.isConnected || selectedId!==state.id) return true;
        state.baseline = fields;
        Object.assign(_formBaseline,fields);
        const dirty = Object.keys(executionChanges(collectScheduleFields(taskDraft || {}),fields)).length > 0;
        formDirty = state.settingsDirty || dirty;
        if (!formDirty) {
            taskDraft = null;
            const saved = schedules.find(t=>t.id===state.id);
            if (saved) {
                editor._scheduleKey = executionEditorKey(saved);
                renderExecution(saved);
            }
        }
        status(dirty ? '' : 'Saved');
        setTimeout(()=>{ if (!state.pending) status(''); },1800);
        return true;
    } catch (error) {
        status('Not saved');
        Dialog.error('Execution changes not saved. ' + error.message);
        return false;
    }
}

async function saveSchedule(existingId) {
    if (_val('f_schedule_mode', '') === 'zp' && _val('z_how', 'once') !== 'once'
        && _val('z_repeat_mode', '') === 'pause'
        && (!document.getElementById('z_repeat_min').reportValidity()
            || !document.getElementById('z_repeat_max').reportValidity())) return;
    var operationContext = _taskerContext();
    captureTaskDraft();
    var prev = schedules.find(function(x) { return x.id === selectedId; }) || {};
    var draft = taskDraft;
    if (!(await prepareScriptPayload(taskDraft, prev.script_path || ''))) return;
    if (!_taskerCurrent(operationContext) || !taskDraft || taskDraft.id !== draft.id || taskDraft.script_path !== draft.script_path) return;
    var payload = { id: existingId || undefined };
    ['name', 'executor', 'script_path', 'args', 'on_overlap', 'max_threads', 'timeout_seconds',
     'use_venv', 'browser_json', 'schedule_mode', 'cron', 'schedule_json', 'enabled',
     'payload_schema', 'payload_values'].forEach(function(key) {
        if (taskDraft && taskDraft[key] !== undefined) payload[key] = taskDraft[key];
    });
    var mode = payload.schedule_mode || 'off';
    payload.cron = mode === 'cron' ? (payload.cron || '').trim() : '';
    payload.schedule_json = mode === 'zp' ? (payload.schedule_json || '') : '';
    if (mode !== 'off' && (prev.schedule_mode !== mode || prev.schedule_json !== payload.schedule_json)) {
        payload.sched_runs = '0';
        payload.sched_started_at = new Date().toISOString();
    }

    // Остальным выделенным — только то, что поменяли в форме, и заранее:
    // после сохранения основной задачи базовая линия уже не та.
    var others = existingId ? _selectedList().slice(1) : [];
    var changed = others.length ? _changedFields(payload) : {};

    var data = await _postSave(payload);
    if (!_taskerCurrent(operationContext)) return;
    if (!data.ok) { Dialog.error(data.error || 'Save failed'); return; }

    var failed = [];
    if (Object.keys(changed).length) {
        for (var i = 0; i < others.length; i++) {
            if (!_taskerCurrent(operationContext)) return;
            var r = await _postSave(_bulkPayload(others[i], changed));
            if (!r.ok) failed.push((others[i].name || others[i].id) + ': ' + (r.error || 'Save failed'));
        }
    }
    selectedId = data.id; taskDraft = null; formDirty = false; _formBaseline = {};
    await loadList();
    selectRow(data.id, true);
    if (failed.length) Dialog.error('Not saved:\n' + failed.join('\n'));
}

async function _postSave(payload) {
    var operationContext = _taskerContext();
    if (window.TaskerBridge && window.TaskerBridge.remote() && payload.id) {
        var source = taskDraft && taskDraft.id === payload.id ? taskDraft : schedules.find(function(s) { return s.id === payload.id; });
        if (source && !payload._revision) payload._revision = source._revision;
    }
    var prev = schedules.find(function(s) { return s.id === payload.id; }) || {};
    if (payload.script_path !== undefined && payload.payload_schema === undefined) {
        var draft = Object.assign({}, prev, payload);
        if (!(await prepareScriptPayload(draft, prev.script_path || ''))) return { ok: false, error: 'Cannot load payload from script' };
        if (draft._scriptPayload) {
            payload.payload_schema = draft.payload_schema;
            payload.payload_values = draft.payload_values;
        }
    }
    try {
        if (!_taskerCurrent(operationContext)) return {ok:false,error:'Node changed'};
        var res = await taskerFetch('/tasker/save', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload) });
        var text = await res.text();
        try { return JSON.parse(text); }
        catch (e) { return { ok: false, error: 'HTTP ' + res.status + ': ' + text.slice(0, 300) }; }
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

// Поля, которые в форме изменили. Имя не размножаем: одинаковые имена у разных задач никому не нужны.
function _changedFields(payload) {
    var out = {};
    Object.keys(_formBaseline).forEach(function(k) {
        if (k === 'name' || payload[k] === undefined) return;
        if (String(payload[k]) !== String(_formBaseline[k])) out[k] = payload[k];
    });
    // Расписание — единое целое: сменили режим — переносим его вместе с настройками.
    if ('schedule_mode' in out) { out.cron = payload.cron; out.schedule_json = payload.schedule_json; }
    return out;
}

function _bulkPayload(target, changed) {
    var p = Object.assign({ id: target.id }, changed);
    if (target._revision) p._revision=target._revision;
    var mode = p.schedule_mode !== undefined ? p.schedule_mode : (target.schedule_mode || 'off');
    var json = p.schedule_json !== undefined ? p.schedule_json : (target.schedule_json || '');
    // Тот же сброс счётчика, что у основной задачи, но по её собственному прошлому.
    if (mode !== 'off' && (target.schedule_mode !== mode || (target.schedule_json || '') !== json)) {
        p.sched_runs = '0';
        p.sched_started_at = new Date().toISOString();
    }
    return p;
}

function _nextDuplicateName(name, existingNames) {
    var match = name.match(/^(.*)\s\((\d+)\)$/);
    var base  = match ? match[1] : name;
    var n     = match ? parseInt(match[2]) : 1;
    var candidate;
    do { n++; candidate = base + ' (' + n + ')'; } while (existingNames.indexOf(candidate) >= 0);
    return candidate;
}

async function uploadSchedule(id) {
    if (!window.TaskerUpload || (window.TaskerBridge && window.TaskerBridge.remote()) || selectedId !== id) return;
    captureTaskDraft();
    var context = _taskerContext(), source = schedules.find(function(s) { return s.id === id; });
    var draft = Object.assign({}, source, taskDraft);
    if (!draft.script_path) { Dialog.error('Choose a task file first.'); return; }
    if (!(await prepareScriptPayload(draft, source.script_path || ''))) return;
    if (!_taskerCurrent(context) || selectedId !== id) return;
    if (draft.executor === 'bas' && draft.payload_values === undefined) {
        var response = await taskerFetch('/tasker/payload?id=' + encodeURIComponent(id));
        if (!response.ok) { Dialog.error('Cannot load BAS overrides'); return; }
        draft.payload_values = (await response.json()).values;
        if (!_taskerCurrent(context) || selectedId !== id) return;
    }
    await window.TaskerUpload.task(draft);
}

async function duplicateSchedule(id) {
    var operationContext=_taskerContext();
    var s = schedules.find(function(x) { return x.id === id; });
    if (!s) return;
    if(window.TaskerBridge&&window.TaskerBridge.remote())s=await window.TaskerBridge.detail(id);
    if(!_taskerCurrent(operationContext))return;
    var newName = _nextDuplicateName(s.name || 'task', schedules.map(function(x) { return x.name || ''; }));
    var res  = await taskerFetch('/tasker/save', {
        method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({ name:newName, executor:s.executor, script_path:s.script_path, args:s.args,
            enabled:'false', cron:s.cron, on_overlap:s.on_overlap, max_threads:s.max_threads,
            timeout_seconds:s.timeout_seconds,
            use_venv:s.use_venv, schedule_mode:s.schedule_mode, schedule_json:s.schedule_json })
    });
    var data = await res.json();
    if (!data.ok) { Dialog.error(data.error || 'Duplicate: save failed'); return; }
    try {
        var pRes  = await taskerFetch('/tasker/payload?id=' + encodeURIComponent(id));
        var pData = await pRes.json();
        if (pData.schema || pData.values)
            await taskerFetch('/tasker/payload', { method:'POST', headers:{'Content-Type':'application/json'},
                body: JSON.stringify({ id:data.id, schema:pData.schema, values:pData.values, _revision:data._revision }) });
    } catch(e) {}
    await loadList();
    selectRow(data.id, false, 'settings');
}

async function deleteSchedule(id, name) {
    var operationContext=_taskerContext();
    var row=schedules.find(function(s){return s.id===id;});var revision=row&&row._revision;
    if (!(await Dialog.confirm('Eliminate "' + (name||id) + '"?', '✕ Eliminate', true))) return;
    if(!_taskerCurrent(operationContext))return;
    var response=await taskerFetch('/tasker/delete', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id,_revision:revision}) });
    if(!response.ok){Dialog.error((await response.json()).error||'Delete failed');return;}
    await _afterDelete();
}

async function deleteSchedules(ids) {
    var operationContext = _taskerContext();
    if (ids.length === 1) {
        var one = schedules.find(function(x) { return x.id === ids[0]; }) || {};
        return deleteSchedule(ids[0], one.name || '');
    }
    var names = ids.map(function(id) {
        var s = schedules.find(function(x) { return x.id === id; }) || {};
        return '  ' + (s.name || id);
    });
    if (!(await Dialog.confirm('Eliminate ' + ids.length + ' tasks?\n' + names.join('\n'), '✕ Eliminate', true))) return;
    for (var i = 0; i < ids.length; i++) {
        if (!_taskerCurrent(operationContext)) return;
        var response=await taskerFetch('/tasker/delete', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:ids[i]}) });
        if(!response.ok){Dialog.error((await response.json()).error||'Delete failed');return;}
    }
    await _afterDelete();
}

async function _afterDelete() {
    selectedIds = new Set();
    selectedId = null;
    closeSse();
    document.getElementById('detailHeader').style.display  = 'none';
    document.getElementById('bottomPanels').style.display  = 'none';
    document.getElementById('hResizer').style.display      = 'none';
    closeSseOutput();
    var dp = document.getElementById('detailPanel');
    dp.style.flex = ''; dp.style.height = '';
    document.getElementById('detailBody').innerHTML = '<div class="empty-state">Select a schedule or create a new one</div>';
    await loadList();
}

async function openScriptFile(filePath) {
    try {
        var res  = await taskerFetch('/tasker/open-file?path=' + encodeURIComponent(filePath));
        var data = await res.json();
        if (!data.ok) Dialog.error(data.error || 'Cannot open file');
    } catch(e) { Dialog.error(e.message); }
}

async function openScriptFolder(filePath) {
    try {
        var res  = await taskerFetch('/tasker/open-folder?path=' + encodeURIComponent(filePath));
        var data = await res.json();
        if (!data.ok) Dialog.error(data.error || 'Cannot open folder');
    } catch(e) { Dialog.error(e.message); }
}

var _scheduleAction = null;
function _renderScheduleAction() {
    var state = _scheduleAction;
    if (state && !_taskerCurrent(state.context)) return;
    var el = document.getElementById('scheduleActionStatus');
    if (el) {
        el.hidden = !state;
        el.textContent = state ? state.text + (state.busy ? ' · ' + Math.floor((Date.now() - state.started) / 1000) + 's elapsed' : '') : '';
        el.style.color = state && state.error ? 'var(--red)' : 'var(--text2)';
    }
    var button = document.getElementById('scheduleToggle');
    if (button) button.disabled = !!(state && state.busy);
}

async function _setScheduleEnabled(list, target) {
    if (!list.length || (_scheduleAction && _scheduleAction.busy && _taskerCurrent(_scheduleAction.context))) return;
    var state = { context: _taskerContext(), busy: true, started: Date.now(), text: '', error: false };
    _scheduleAction = state;
    var label = target === 'false' ? 'Pause schedule' : 'Enable schedule';
    var confirmed = 0, attempted = 0, failed = [], remote = window.TaskerBridge && window.TaskerBridge.remote();
    var timer = setInterval(_renderScheduleAction, 1000);
    try {
        for (var i = 0; i < list.length; i++) {
            if (!_taskerCurrent(state.context)) return;
            var task = list[i], response = null, stop = false;
            state.text = label + ': ' + (i + 1) + '/' + list.length + ' · ' + (task.name || task.id) + ' · waiting for response';
            _renderScheduleAction();
            attempted++;
            try {
                var body = { id: task.id, enabled: target };
                if (task._revision) body._revision = task._revision;
                response = await taskerFetch('/tasker/save', { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify(body) });
                stop = remote && (response.status === 202 || response.status >= 500 || response.status === 401 || response.status === 403);
                var data;
                try { data = await response.json(); }
                catch (e) { stop = remote; throw new Error('Invalid server response (HTTP ' + response.status + '); command result is unconfirmed'); }
                if (!_taskerCurrent(state.context)) return;
                if (!response.ok || data.ok === false || response.status === 202) throw new Error(data.error || 'HTTP ' + response.status);
                confirmed++;
            } catch (e) {
                if (!_taskerCurrent(state.context)) return;
                failed.push((task.name || task.id) + ': ' + e.message);
                // A broken connection must not cost one full timeout per remaining task.
                if (remote && (!response || stop)) {
                    failed.push('Batch stopped. ' + (list.length - attempted) + ' not sent. Check commands before repeating an unconfirmed command.');
                    break;
                }
            }
        }
        if (!_taskerCurrent(state.context)) return;
        state.busy = false;
        state.error = failed.length > 0;
        state.text = label + ': ' + confirmed + '/' + list.length + ' confirmed.'
            + (target === 'false' ? ' Running instances continue; use Interrupt to stop them.' : '')
            + (failed.length ? '\n' + failed.join('\n') : '');
        _renderScheduleAction();
        _reportFailed(label, failed);
        try { await loadList(); }
        catch (e) {
            if (_taskerCurrent(state.context)) {
                state.error = true;
                state.text += '\nTask list could not be refreshed; displayed state may be stale: ' + e.message;
            }
        }
    } finally {
        clearInterval(timer);
        state.busy = false;
        if (_scheduleAction === state && _taskerCurrent(state.context)) _renderScheduleAction();
    }
}

async function toggleEnabled(id, current) {
    var newVal = current === 'true' ? 'false' : 'true';
    var s = schedules.find(function(x) { return x.id === id; });
    if (!s) return;
    await _setScheduleEnabled([s], newVal);
}

async function resetAttempts() {
    var context = _taskerContext();
    var tasks = _selectedList();
    var failed = [];
    for (var task of tasks) {
        if (!_taskerCurrent(context)) return;
        try {
            var res = await taskerFetch('/tasker/reset-attempts', {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({id: task.id})
            });
            var data = await res.json();
            if (!res.ok || data.ok !== true) failed.push((task.name || task.id) + ': ' + (data.error || 'Reset failed'));
        } catch (e) {
            if (e.name === 'AbortError') return;
            failed.push((task.name || task.id) + ': ' + e.message);
        }
    }
    if (!_taskerCurrent(context)) return;
    await loadList();
    if (failed.length) Dialog.error(failed.join('\n'));
}

async function resumeSchedule(id) {
    var res = await taskerFetch('/tasker/resume', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({id:id}) });
    if (!res.ok) { alert((await res.json()).error || 'Could not resume schedule'); return; }
    await loadList();
}

/// Сколько прогонов заказано полем рядом с кнопкой Run. Поля может не быть:
/// карточка задачи перерисовывается, и вызов способен пережить её замену.
function _runCount() {
    var el = document.getElementById('runCount');
    var n  = parseInt((el && el.value) || '1', 10);
    if (!isFinite(n) || n < 1) return 1;
    return Math.min(n, MAX_BURST);
}

async function runNow(id) {
    var res = await taskerFetch('/tasker/run', {
        method:  'POST',
        headers: {'Content-Type':'application/json'},
        body:    JSON.stringify({id: id, count: _runCount()})
    });
    if (!res.ok) {
        var err = await res.json().catch(function() { return {}; });
        Dialog.error(err.error || ('Run failed: HTTP ' + res.status));
        return;
    }
    await loadList();
    startSseOutput(id);
}

async function buildCsx(id) {
    var btn = event.target;
    btn.disabled = true; btn.textContent = '⏳...';
    try {
        var res  = await taskerFetch('/tasker/build', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id}) });
        var data = await res.json();
        if (data.ok) { btn.textContent = '✅ OK'; btn.style.borderColor = 'var(--green)'; btn.style.color = 'var(--green)'; }
        else { btn.textContent = '❌ Err'; btn.style.borderColor = 'var(--red)'; btn.style.color = 'var(--red)'; await Dialog.alert(data.errors.join('\n'), '🔨 Check errors'); }
    } catch(e) { btn.textContent = '❌'; }
    finally { setTimeout(function() { btn.disabled = false; btn.textContent = '🔨 Check'; btn.style.borderColor = 'var(--steel)'; btn.style.color = 'var(--steel)'; }, 3000); }
}

/// Сколько прогонов ждёт очереди. Остановка всех инстансов без этого выглядела бы
/// как остановка задачи, а через две секунды очередь подняла бы следующий.
async function _pendingCount(id) {
    try {
        if(window.TaskerBridge&&window.TaskerBridge.remote()){var page=await (await window.TaskerBridge.api('tasks/'+encodeURIComponent(id)+'/queue?limit=1')).json();return page.total_pending||0;}
        var list = await (await taskerFetch('/tasker/queue?id=' + encodeURIComponent(id))).json();
        return (list || []).filter(function(q) { return q.status === 'pending'; }).length;
    } catch (e) { return 0; }
}

async function _offerQueueDrop(id) {
    var operationContext=_taskerContext();
    var pending = await _pendingCount(id);
    if (!pending||!_taskerCurrent(operationContext)) return;
    if (await Dialog.confirm(pending + ' more run(s) are queued and will start as threads free up.\nDrop them too?', '■ Interrupt', true) && _taskerCurrent(operationContext))
        await taskerFetch('/tasker/clear-queue', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id}) });
}

async function stopNow(id) {
    var operationContext=_taskerContext();
    var res       = await taskerFetch('/tasker/instances?id=' + encodeURIComponent(id));
    var instances = await res.json().catch(function() { return []; }) || [];
    if(!_taskerCurrent(operationContext))return;
    if (instances.length === 0) {
        await taskerFetch('/tasker/stop', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id}) });
        await _offerQueueDrop(id);
    } else if (instances.length === 1) {
        if (!(await Dialog.confirm('Kill running instance?', '■ Interrupt', true))) return;
        if(!_taskerCurrent(operationContext))return;
        await taskerFetch('/tasker/kill-instance', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id, runId:instances[0].runId}) });
    } else {
        var chosen = await _pickInstanceToKill(id, instances);
        if (chosen === null||!_taskerCurrent(operationContext)) return;
        var url = chosen === '__all__' ? '/tasker/stop' : '/tasker/kill-instance';
        var body = chosen === '__all__' ? {id:id} : {id:id, runId:chosen};
        await taskerFetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
        // Убийство одного инстанса очередь не трогает: человек снял именно его.
        if (chosen === '__all__') await _offerQueueDrop(id);
    }
    await loadList();
}

async function restartNow(id) {
    var operationContext = _taskerContext();
    await taskerFetch('/tasker/stop', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({id: id}) });
    await new Promise(function(r) { setTimeout(r, 800); });
    if (!_taskerCurrent(operationContext)) return;
    await taskerFetch('/tasker/run', { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({id: id, count: _runCount()}) });
    await loadList();
    startSseOutput(id);
}

function _pickInstanceToKill(id, instances) {
    return new Promise(function(resolve) {
        var overlay = document.getElementById('killPickOverlay');
        if (!overlay) {
            overlay = document.createElement('div');
            overlay.id = 'killPickOverlay';
            overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.6);display:flex;align-items:center;justify-content:center;z-index:9999';
            document.body.appendChild(overlay);
        }
        overlay.innerHTML =
            '<div style="background:var(--bg1);border:1px solid var(--border);border-radius:var(--radius);padding:var(--sp-20);width:360px;max-width:calc(100vw - 32px);max-height:calc(100vh - 32px);box-sizing:border-box;display:flex;flex-direction:column;overflow:hidden">'
            + '<div style="font-weight:600;margin-bottom:12px;flex-shrink:0">Select instance to kill</div>'
            + '<div style="min-height:0;overflow-y:auto">'
            + instances.map(function(inst) {
                return '<div style="display:flex;align-items:center;gap:8px;margin:4px 0;padding:4px 0;border-bottom:1px solid var(--border)">'
                    + '<span style="font-family:monospace;font-size:11px;flex:1;color:var(--accent)">' + escHtml(inst.runId) + '</span>'
                    + '<span style="color:var(--text2);font-size:11px">' + inst.uptimeSec + 's</span>'
                    + '<button class="btn stop sm" onclick="_killPickResolve(\'' + escHtml(inst.runId) + '\')">■ Kill</button>'
                    + '</div>';
            }).join('')
            + '</div><div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;flex-shrink:0">'
            + '<button class="btn sm" onclick="_killPickResolve(null)">Cancel</button>'
            + '<button class="btn danger sm" onclick="_killPickResolve(\'__all__\')">■ Kill all</button>'
            + '</div></div>';
        overlay.style.display = 'flex';
        window._killPickResolve = function(val) { overlay.style.display = 'none'; window._killPickResolve = null; resolve(val); };
    });
}

async function killOneInstance(id, runId) {
    await taskerFetch('/tasker/kill-instance', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id, runId:runId}) });
}

async function clearQueue(id) {
    await taskerFetch('/tasker/clear-queue', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id}) });
}

// ── Действия над несколькими выделенными задачами ────────────────────────────
// Каждая задача — отдельный запрос; отказ одной не останавливает остальные,
// отказы собираются и показываются одним окном в конце.

async function _postTask(url, body) {
    try {
        var res  = await taskerFetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
        var text = await res.text();
        var data = {};
        try { data = text ? JSON.parse(text) : {}; } catch (e) {}
        if (res.ok && data.ok !== false) return null;
        return data.error || ('HTTP ' + res.status + (text ? ': ' + text.trim().slice(0, 200) : ''));
    } catch (e) {
        return e.message;
    }
}

function _taskerContext() { return window.TaskerBridge ? window.TaskerBridge.context() : null; }
function _taskerCurrent(context) { return !context || window.TaskerBridge.isCurrent(context); }
async function _forSelected(list, url, bodyFn, context) {
    context = context || _taskerContext();
    var failed = [];
    for (var i = 0; i < list.length; i++) {
        if (!_taskerCurrent(context)) break;
        var body=bodyFn(list[i]);if(list[i]._revision)body._revision=list[i]._revision;
        var err = await _postTask(url, body);
        if (err) failed.push((list[i].name || list[i].id) + ': ' + err);
    }
    return failed;
}

function _reportFailed(what, failed) {
    if (failed.length) Dialog.error(what + ':\n' + failed.join('\n'));
}

function _namesList(list) {
    return list.map(function(s) { return '  ' + (s.name || s.id); }).join('\n');
}

async function runSelected() {
    var list  = _selectedList();
    var count = _runCount();
    var failed = await _forSelected(list, '/tasker/run', function(s) { return { id: s.id, count: count }; });
    await loadList();
    if (selectedId) startSseOutput(selectedId);
    _reportFailed('Not started', failed);
}

// Если хоть одно расписание в группе включено — ставим на паузу все, иначе включаем все.
async function toggleEnabledSelected() {
    var list = _selectedList().filter(function(s) { return (s.schedule_mode || 'off') !== 'off'; });
    if (!list.length) return;
    var target = list.some(function(s) { return s.enabled !== 'false'; }) ? 'false' : 'true';
    await _setScheduleEnabled(list.filter(function(s) { return (s.enabled === 'false' ? 'false' : 'true') !== target; }), target);
}

async function resumeSelected() {
    var list = _selectedList().filter(scheduleHeld);
    var failed = await _forSelected(list, '/tasker/resume', function(s) { return { id: s.id }; });
    await loadList();
    _reportFailed('Not resumed', failed);
}

async function stopSelected() {
    var operationContext=_taskerContext();
    var list = _selectedList();
    if (!(await Dialog.confirm('Interrupt ' + list.length + ' tasks?\n' + _namesList(list), '■ Interrupt', true))) return;
    if(!_taskerCurrent(operationContext))return;
    var failed = await _forSelected(list, '/tasker/stop', function(s) { return { id: s.id }; },operationContext);
    // Как и у одной задачи: без сброса очереди следующий прогон поднимется сам.
    var queued = [];
    for (var i = 0; i < list.length; i++) {
        if(!_taskerCurrent(operationContext))return;
        var pending = await _pendingCount(list[i].id);
        if (pending) queued.push({ s: list[i], pending: pending });
    }
    if (queued.length) {
        var lines = queued.map(function(q) { return '  ' + (q.s.name || q.s.id) + ': ' + q.pending; }).join('\n');
        if (await Dialog.confirm('Queued runs will start as threads free up:\n' + lines + '\nDrop them too?', '■ Interrupt', true))
            failed = failed.concat(await _forSelected(queued.map(function(q) { return q.s; }), '/tasker/clear-queue', function(s) { return { id: s.id }; },operationContext));
    }
    await loadList();
    _reportFailed('Not interrupted', failed);
}

async function restartSelected() {
    var operationContext = _taskerContext();
    var list  = _selectedList();
    var count = _runCount();
    var failed = await _forSelected(list, '/tasker/stop', function(s) { return { id: s.id }; });
    await new Promise(function(r) { setTimeout(r, 800); });
    if (!_taskerCurrent(operationContext)) return;
    failed = failed.concat(await _forSelected(list, '/tasker/run', function(s) { return { id: s.id, count: count }; }, operationContext));
    await loadList();
    if (selectedId) startSseOutput(selectedId);
    _reportFailed('Not restarted', failed);
}

function deleteSelected() {
    return deleteSchedules(_selectedList().map(function(s) { return s.id; }));
}


function onThreadsChanged() {
    var threads = document.getElementById('threadsLabel');
    var overlap = document.getElementById('overlapLabel');
    var tEl   = document.getElementById('f_max_threads');
    var oEl   = document.getElementById('f_on_overlap');
    if (!threads || !overlap || !tEl || !oEl) return;

    var n    = parseInt(tEl.value, 10) || 1;
    var full = { skip:         'extra scheduled runs are dropped',
                 parallel:     'extra runs queue up and start as threads free up',
                 kill_restart: 'running instances are stopped and started again' }[oEl.value] || '';

    overlap.title = 'When all threads are busy, ' + full + '.';
    threads.title = tEl.closest?.('.execution-limits')?.dataset.executor === 'bas'
        ? 'One BAS engine runs the series with up to ' + n + ' concurrent workers.'
        : n > 1 ? 'Up to ' + n + ' instances can run at once. Starts are staggered by 1–5 seconds.'
                : 'Only one instance can run at a time.';
}

function onOverlapChanged() { onThreadsChanged(); }

// ── Resizers ──────────────────────────────────────────────────────────────────

function restoreLayout() {
    var st = _PS.load();
    _outputAutoScroll = st.outputAutoScroll !== false;
    var autoScroll = document.getElementById('outAutoScroll');
    if (autoScroll) autoScroll.checked = _outputAutoScroll;
    if (st.listW) document.getElementById('tasksPanel').style.width = st.listW + 'px';
    if (st.detailH && st.bottomH) {
        var tp = document.getElementById('detailPanel');
        var bp = document.getElementById('bottomPanels');
        tp.style.flex = 'none'; tp.style.height = st.detailH + 'px'; bp.style.height = st.bottomH + 'px';
    }
    // Вкладка Logs переименована в Traffic — переносим сохранённый выбор.
    if (st.activeTab === 'logs') st.activeTab = 'traffic';
    if (st.activeTab) { activeTab = st.activeTab; setActiveTab(st.activeTab); }
}

function initResizer() {
    var resizer = document.getElementById('resizer');
    var panel   = document.getElementById('tasksPanel');
    var dragging = false, startX, startW;
    resizer.addEventListener('mousedown', function(e) { dragging = true; startX = e.clientX; startW = panel.offsetWidth; document.body.style.cursor = 'col-resize'; document.body.style.userSelect = 'none'; });
    document.addEventListener('mousemove', function(e) { if (!dragging) return; panel.style.width = Math.max(180, startW + (e.clientX - startX)) + 'px'; });
    document.addEventListener('mouseup',   function()  { if (dragging) { dragging = false; document.body.style.cursor = ''; document.body.style.userSelect = ''; _PS.save({listW: panel.offsetWidth}); } });
}

function initHResizer() {
    var resizer  = document.getElementById('hResizer');
    var topPanel = document.getElementById('detailPanel');
    var botPanel = document.getElementById('bottomPanels');
    if (!resizer) return;
    var dragging = false, startY, startTop, startBottom;
    resizer.addEventListener('mousedown', function(e) {
        dragging = true; startY = e.clientY;
        startTop = topPanel.offsetHeight; startBottom = botPanel.offsetHeight;
        document.body.style.cursor = 'row-resize'; document.body.style.userSelect = 'none';
        e.preventDefault();
    });
    document.addEventListener('mousemove', function(e) {
        if (!dragging) return;
        var dy = e.clientY - startY;
        topPanel.style.flex   = 'none';
        topPanel.style.height = Math.max(100, startTop + dy) + 'px';
        botPanel.style.height = Math.max(60, startBottom - dy) + 'px';
    });
    document.addEventListener('mouseup', function() {
        if (dragging) {
            dragging = false;
            document.body.style.cursor = ''; document.body.style.userSelect = '';
            _PS.save({detailH: topPanel.offsetHeight, bottomH: botPanel.offsetHeight});
        }
    });
}

// ── Dialog ────────────────────────────────────────────────────────────────────

var Dialog = {
    _resolve: null,
    _open: function(icon, title, msg, mode) {
        document.getElementById('dialogIcon').textContent  = icon;
        document.getElementById('dialogTitle').textContent = title;
        document.getElementById('dialogMsg').textContent   = msg;
        document.getElementById('dialogInput').style.display = mode === 'prompt' ? 'block' : 'none';
        document.getElementById('dialogOverlay').classList.add('open');
        var self = this;
        return new Promise(function(r) { self._resolve = r; });
    },
    _close: function(val) {
        document.getElementById('dialogOverlay').classList.remove('open');
        if (this._resolve) { this._resolve(val); this._resolve = null; }
    },
    _buttons: function(btns) {
        var container = document.getElementById('dialogButtons');
        var self = this;
        container.innerHTML = '';
        btns.forEach(function(b) {
            var button = document.createElement('button');
            button.className = 'btn ' + (b.cls || '');
            button.textContent = b.label;
            button.onclick = function() { self._close(b.val); };
            container.appendChild(button);
        });
    },
    alert:   function(msg, title)       { this._buttons([{label:'OK',cls:'primary',val:true}]); return this._open('i', title||'Info', msg, 'alert'); },
    confirm: function(msg, title, danger) { this._buttons([{label:'Cancel',cls:'',val:false},{label:'Confirm',cls:danger?'danger':'primary',val:true}]); return this._open('?', title||'Confirm', msg, 'confirm'); },
    error:   function(msg, title)       { return this.alert(msg, title||'Error'); },
    prompt: async function(msg, title) {
        var input=document.getElementById('dialogInput');input.value='';
        this._buttons([{label:'Cancel',cls:'',val:false},{label:'Create',cls:'primary',val:true}]);
        var result=await this._open('+',title||'Folder',msg,'prompt');
        return result ? input.value.trim() : null;
    },
};

// ── Payload tab ───────────────────────────────────────────────────────────────

var pmScheduleId = null;
var pmSchema     = [];
var pmValues     = {};
var pmContext = null, pmSequence = 0;
var FIELD_TYPES  = ['text','password','boolean','select','multiselect','file','section','html','tab'];

async function _loadPayload(id) {
    var context=_taskerContext(),sequence=pmSequence;
    if (taskDraft && taskDraft.id === id && taskDraft._scriptPayload) {
        var draft = taskDraft;
        pmSchema = []; pmValues = {};
        if (!(await prepareScriptPayload(draft, ''))) return;
        if(!_taskerCurrent(context)||sequence!==pmSequence)return false;
        pmSchema = draft.payload_schema ? JSON.parse(draft.payload_schema) : [];
        pmValues = draft.payload_values ? JSON.parse(draft.payload_values) : {};
        return;
    }
    try {
        var res  = await taskerFetch('/tasker/payload?id=' + encodeURIComponent(id));
        var data = await res.json();
        if(!_taskerCurrent(context)||sequence!==pmSequence)return false;
        pmSchema = data.schema ? JSON.parse(data.schema) : [];
        pmValues = data.values ? JSON.parse(data.values) : {};
    } catch(e) { if(e.name==='AbortError')return false;pmSchema = []; pmValues = {}; }
}

var pmPreviewTimer = null;
var pmScriptPath = null;
var pmLoaded = false;

async function renderPayloadTab(s) {
    if (s.executor === 'bas') return renderBasPayload(s);
    var body = document.getElementById('detailBody');
    if (pmLoaded && pmScheduleId === s.id && pmScriptPath === s.script_path && document.getElementById('payloadEditor')) return;
    body.innerHTML = document.getElementById('payloadTemplate').innerHTML;
    var editor = document.getElementById('payloadEditor');
    editor.querySelectorAll('button').forEach(function(button) { button.disabled = true; });
    await openPayloadEditor(s.id);
    if (pmLoaded && document.getElementById('payloadEditor') === editor) {
        editor.querySelectorAll('button').forEach(function(button) { button.disabled = false; });
        bindDetailSave(editor,s,readPayloadFields);
    }
}

async function openPayloadEditor(id) {
    var s = taskDraft || schedules.find(function(x) { return x.id === id; }) || {};
    var cached = pmLoaded && pmScheduleId === id && pmScriptPath === s.script_path;
    pmLoaded = false;
    var context=_taskerContext(),sequence=++pmSequence;pmContext=context;
    pmScheduleId = id;
    pmScriptPath = s.script_path;
    if(!cached && (await _loadPayload(id)===false||!_taskerCurrent(context)||sequence!==pmSequence)) { if (sequence === pmSequence) resetPayloadEditor(); return; }
    pmLoaded = true;
    document.getElementById('payloadImport').style.display = 'none';
    vmActiveTab = 0;
    renderPayloadFields();
}
function resetPayloadEditor() { pmSequence++;pmScheduleId=null;pmContext=null;pmScriptPath=null;pmLoaded=false;if(pmPreviewTimer)clearTimeout(pmPreviewTimer); }

function _collectValues() {
    document.querySelectorAll('#valuesBody [data-vkey]').forEach(function(el) {
        pmValues[el.dataset.vkey] = el.type === 'checkbox' ? (el.checked ? 'true' : 'false')
            : el.multiple ? Array.from(el.selectedOptions).map(function(o) { return o.value; }).join(',') : el.value;
    });
}

function renderPayloadFields() {
    renderValues();
    renderConstructor();
    refreshPayloadPreview();
}

// Превью считает сервер (/tasker/args-preview): правила сборки флагов живут в одном месте.
function refreshPayloadPreview() {
    if (pmPreviewTimer) clearTimeout(pmPreviewTimer);
    pmPreviewTimer = setTimeout(_loadPayloadPreview, 300);
}

async function _loadPayloadPreview() {
    pmPreviewTimer = null;
    var el = document.getElementById('payloadPreview');
    if (!el || !pmScheduleId || !_taskerCurrent(pmContext)) return;
    var sequence = pmSequence;
    try {
        var res  = await taskerFetch('/tasker/args-preview', { method:'POST', headers:{'Content-Type':'application/json'},
            body: JSON.stringify({id:pmScheduleId, schema:JSON.stringify(pmSchema), values:JSON.stringify(pmValues)}) });
        var data = await res.json();
        if (sequence !== pmSequence || document.getElementById('payloadPreview') !== el) return;
        if (!data.ok) { el.textContent = '[' + (data.step || 'error') + '] ' + (data.error || ''); return; }
        var text = data.command || data.note || '';
        (data.skipped || []).forEach(function(f) { text += '\n' + f + ' skipped: set in Args'; });
        el.textContent = text;
    } catch(e) { if (sequence === pmSequence) el.textContent = e.message; }
}

function readPayloadFields() {
    _collectValues();
    return {schema:JSON.stringify(pmSchema), values:JSON.stringify(pmValues)};
}

async function savePayload() {
    try { return await persistPayload(); }
    catch (error) { Dialog.error(error.message); }
}

async function persistPayload(fields,revision) {
    const bas = fields && activeTab==='payload' && document.getElementById('basPayload');
    if (!bas && (!pmLoaded||!pmScheduleId||!_taskerCurrent(pmContext))) return;
    if (!fields) fields = readPayloadFields();
    for (var i = 0; !bas && i < pmSchema.length; i++) {
        var f = pmSchema[i];
        if (f.type !== 'section' && f.type !== 'html' && f.type !== 'tab' && !(f.key || '').trim()) throw Error('Field #'+(i+1)+' must have a key.');
    }
    var id = bas ? selectedId : pmScheduleId;
    var schema = fields.schema, values = fields.values;
    var saved = schedules.find(function(s) { return s.id === id; });
    if (taskDraft && taskDraft.id === id && saved && (taskDraft.script_path || '') !== (saved.script_path || '')) {
        taskDraft.payload_schema = schema;
        taskDraft.payload_values = values;
        formDirty = true;
        return;
    }
    const context = _taskerContext();
    var res = await taskerFetch('/tasker/payload', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id, schema, values, _revision:revision}) });
    var data = await res.json();
    if (!res.ok || !data.ok) throw Error(data.error || 'Save failed');
    if (!_taskerCurrent(context)) return data;
    payloadSaved(id, schema, values);
    if (data._revision) {
        const current = schedules.find(t=>t.id===id);
        if (current) current._revision = data._revision;
        if (taskDraft?.id===id) taskDraft._revision = data._revision;
    }
    return data;
}

function payloadSaved(id, schema, values) {
    var s = schedules.find(function(x) { return x.id === id; });
    if (s) { s.payload_schema = schema; s.payload_values = values; }
    if (taskDraft && taskDraft.id === id) { taskDraft.payload_schema = schema; taskDraft.payload_values = values; }
    refreshExecutionCommand(id);
}

function togglePayloadImport() {
    var box  = document.getElementById('payloadImport');
    var open = box.style.display === 'none';
    box.style.display = open ? '' : 'none';
    if (!open) return;
    var input = document.getElementById('importPayloadInput');
    input.value = '';
    setTimeout(function() { input.focus(); }, 50);
}

// Импорт только заполняет окно; в БД попадает по Save, как любая правка.
function applyPayloadImport() {
    var raw = document.getElementById('importPayloadInput').value.trim();
    if (!raw) return;
    try {
        var parsed = JSON.parse(raw);
        if (typeof parsed.schema !== 'string' || typeof parsed.values !== 'string') { Dialog.error('Missing schema or values fields'); return; }
        pmSchema = parsed.schema ? JSON.parse(parsed.schema) : [];
        pmValues = parsed.values ? JSON.parse(parsed.values) : {};
    } catch(e) { Dialog.error('Invalid JSON: ' + e.message); return; }
    document.getElementById('payloadImport').style.display = 'none';
    renderPayloadFields();
}

async function exportPayload() {
    _collectValues();
    try {
        await navigator.clipboard.writeText(JSON.stringify({ schema:JSON.stringify(pmSchema), values:JSON.stringify(pmValues) }, null, 2));
        Dialog.alert('Payload JSON copied to clipboard.', 'Exported');
    } catch(e) { Dialog.error(e.message); }
}

async function clearPayload() {
    if(!_taskerCurrent(pmContext))return;
    var operationContext=_taskerContext();
    var id = pmScheduleId;
    if (!id) return;
    if (!(await Dialog.confirm('Delete payload schema and values? The script will stop receiving payload flags.', '🗑 Clear payload', true))) return;
    if(!_taskerCurrent(operationContext))return;
    try {
        var res  = await taskerFetch('/tasker/payload', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id, schema:'', values:''}) });
        var data = await res.json();
        if (!res.ok || !data.ok) { Dialog.error(data.error || 'Clear failed'); return; }
        payloadSaved(id, '', '');
        if (pmScheduleId === id) {
            pmSchema = []; pmValues = {}; renderPayloadFields();
            const state = document.getElementById('payloadEditor')?._detailSave;
            if (state) {
                state.baseline = readPayloadFields();
                state.revision = data._revision || state.revision;
                formDirty = false;
            }
        }
    } catch(e) { Dialog.error(e.message); }
}

// Поля схемы из параметров скрипта (/tasker/script-params). Флагом payload
// становится только длинный именованный параметр, чьё имя переживает обратный
// путь camelCase → kebab-case в PayloadArgs. Остальное перечисляется в skipped
// и остаётся в Args. Имеющиеся поля и значения не трогаются.
function schemaFromScriptParams(schema, values, params) {
    var out  = schema.slice();
    var vals = Object.assign({}, values);
    var have = {};
    out.forEach(function(f) { if (f.key) have[f.key] = true; });
    var added = [], skipped = [];

    (params || []).forEach(function(p) {
        var names = p.names || [];
        if (!names.length) { skipped.push((p.exprs && p.exprs.names ? String(p.exprs.names) : '?') + ': name is computed at run time'); return; }
        var label = names.join(', ');
        if (p.positional) { skipped.push(label + ': positional, stays in Args'); return; }
        if (p.subcommand) { skipped.push(label + ': belongs to subcommand ' + p.subcommand); return; }
        var flag = names.filter(function(n) { return n.indexOf('--') === 0; })[0];
        if (!flag) { skipped.push(label + ': short flag only'); return; }
        if (flag === '--help') return;
        if (p.action === 'store_false') { skipped.push(flag + ': store_false has no payload form'); return; }

        var key = flag.slice(2).replace(/-([a-z])/g, function(_, c) { return c.toUpperCase(); });
        if (key.replace(/(?!^)(?=[A-Z])/g, '-').toLowerCase() !== flag.slice(2)) { skipped.push(flag + ': name does not map back to the same flag'); return; }
        if (have[key]) { skipped.push(flag + ': already in schema'); return; }

        var type = (p.action === 'store_true' || p.is_flag === true) ? 'boolean'
                 : Array.isArray(p.choices) ? 'select' : 'text';
        var field = { key: key, label: p.help || key, type: type, options: type === 'select' ? p.choices.join(',') : '' };
        // Нет значения по умолчанию (None) или пустой список у append: пусто значит
        // «не передавать» — иначе --key "" добавит скрипту пустую строку.
        var noDefault = p.default === undefined || p.default === null
            || (Array.isArray(p.default) && p.default.length === 0);
        if (type !== 'boolean' && noDefault) field.skipEmpty = true;
        out.push(field);
        have[key] = true;
        added.push(flag);

        if (vals[key] === undefined && p.default !== undefined && p.default !== null)
            vals[key] = Array.isArray(p.default) ? p.default.join(',') : String(p.default);
    });
    return { schema: out, values: vals, added: added, skipped: skipped };
}

// Заполняет только окно; в БД схема попадает по Save.
async function importSchemaFromScript() {
    if (!pmScheduleId) return;
    var sequence = pmSequence;
    var id = pmScheduleId;
    var draft = taskDraft && taskDraft.id === id ? taskDraft : null;
    var data;
    try {
        var url = draft && draft.executor === 'python'
            ? '/tasker/script-params?path=' + encodeURIComponent(draft.script_path) + '&venv=' + (draft.use_venv === 'true')
            : '/tasker/script-params?id=' + encodeURIComponent(id);
        var res = await taskerFetch(url);
        data = await res.json();
    } catch(e) { Dialog.error(e.message); return; }
    if (sequence !== pmSequence || pmScheduleId !== id || (draft && taskDraft && taskDraft.script_path !== draft.script_path)) return;
    if (!res.ok || !data.ok) { Dialog.error('[' + (data.step || 'error') + '] ' + (data.error || '')); return; }

    var r = schemaFromScriptParams([], {}, data.params);
    pmSchema = r.schema;
    pmValues = r.values;
    renderPayloadFields();

    var lines = ['Added: ' + (r.added.length ? r.added.join(' ') : 'nothing')];
    if (r.skipped.length) lines.push('Skipped:\n' + r.skipped.join('\n'));
    if (data.uses_sys_argv) lines.push('The script also reads sys.argv directly: check those arguments by hand.');
    Dialog.alert(lines.join('\n\n'), 'Schema from script');
}

function renderConstructor() {
    var body = document.getElementById('schemaBody');
    function thirdColProp(f) { return (f.type === 'select' || f.type === 'multiselect') ? 'options' : 'label'; }
    function thirdColVal(f)  { return (f.type === 'select' || f.type === 'multiselect') ? (f.options||'') : (f.label||''); }
    function thirdColPlaceholder(f) {
        if (f.type === 'select' || f.type === 'multiselect') return 'opt1, opt2';
        if (f.type === 'section') return 'Section title';
        if (f.type === 'html')    return '<b>HTML</b>...';
        if (f.type === 'tab')     return 'Tab title';
        return 'Label';
    }
    function keyInput(f, i) {
        var disabled = (f.type==='section'||f.type==='html'||f.type==='tab') ? ' disabled style="opacity:0.35"' : '';
        return '<input class="schema-input" placeholder="key" value="' + escHtml(f.key) + '"' + disabled + ' oninput="pmSchemaUpdate(' + i + ',\'key\',this.value)">';
    }
    // Пустое значение по умолчанию уходит скрипту как --key "". Галка — для полей,
    // где пусто значит «не задано»: тогда флаг не передаётся вовсе.
    function skipEmptyCell(f, i) {
        if (f.type === 'boolean' || f.type === 'section' || f.type === 'html' || f.type === 'tab') return '<span></span>';
        return '<label class="schema-skip" title="Do not pass the flag when the value is empty">'
            + '<input type="checkbox"' + (f.skipEmpty ? ' checked' : '') + ' onchange="pmSchemaUpdate(' + i + ',\'skipEmpty\',this.checked)">skip</label>';
    }
    var rows = pmSchema.map(function(f, i) {
        var typeOpts = FIELD_TYPES.map(function(t) { return '<option value="' + t + '"' + (f.type===t?' selected':'') + '>' + t + '</option>'; }).join('');
        return '<div class="schema-field-row" draggable="true" data-idx="' + i + '">'
            + '<span class="schema-drag-handle" title="Drag to reorder">⠿</span>'
            + keyInput(f, i)
            + '<select class="schema-input" onchange="pmSchemaUpdate(' + i + ',\'type\',this.value);renderConstructor()">' + typeOpts + '</select>'
            + '<input class="schema-input" placeholder="' + thirdColPlaceholder(f) + '" value="' + escHtml(thirdColVal(f)) + '" oninput="pmSchemaUpdate(' + i + ',\'' + thirdColProp(f) + '\',this.value)">'
            + skipEmptyCell(f, i)
            + '<button class="schema-del" onclick="pmSchemaRemove(' + i + ')">✕</button>'
            + '</div>';
    }).join('');
    body.innerHTML = (pmSchema.length ? '<div class="schema-col-header"><span></span><span>Key</span><span>Type</span><span>Label / Options</span><span>Empty</span><span></span></div>' : '')
        + rows
        + '<div class="schema-actions">'
        + '<button class="btn sm" onclick="pmSchemaAdd(\'text\')">+ Field</button>'
        + '<button class="btn sm accent" onclick="pmSchemaAdd(\'section\')">+ Section</button>'
        + '<button class="btn sm" onclick="pmSchemaAdd(\'html\')">+ HTML</button>'
        + '<button class="btn sm" title="Replace payload with the script\'s argparse / click parameters" onclick="importSchemaFromScript()">↻ From script</button>'
        + (pmSchema.length === 0 ? '<span style="color:var(--text2);font-size:10px;margin-left:6px">No fields</span>' : '')
        + '</div>';
    _bindSchemaDrag(body);
}
function pmSchemaUpdate(idx, prop, val) {
    if (!pmSchema[idx]) return;
    _collectValues();
    pmSchema[idx][prop] = val;
    if (prop === 'type' && (val === 'section' || val === 'html' || val === 'tab')) pmSchema[idx].key = '';
    renderValues(); refreshPayloadPreview();
}
function pmSchemaAdd(type)   { _collectValues(); pmSchema.push({key:'',label:'',type:type||'text',options:''}); renderPayloadFields(); }
function pmSchemaRemove(idx) { _collectValues(); pmSchema.splice(idx, 1); renderPayloadFields(); }

var _dragSrcIdx = null;
function _bindSchemaDrag(container) {
    container.querySelectorAll('.schema-field-row[draggable]').forEach(function(row) {
        row.addEventListener('dragstart', function(e) { _dragSrcIdx = parseInt(row.dataset.idx); row.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
        row.addEventListener('dragend',   function()  { row.classList.remove('dragging'); container.querySelectorAll('.schema-field-row').forEach(function(r) { r.classList.remove('drag-over'); }); });
        row.addEventListener('dragover',  function(e) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; container.querySelectorAll('.schema-field-row').forEach(function(r) { r.classList.remove('drag-over'); }); row.classList.add('drag-over'); });
        row.addEventListener('drop',      function(e) { e.preventDefault(); var targetIdx = parseInt(row.dataset.idx); if (_dragSrcIdx === null || _dragSrcIdx === targetIdx) return; _collectValues(); pmSchema.splice(targetIdx, 0, pmSchema.splice(_dragSrcIdx, 1)[0]); _dragSrcIdx = null; renderPayloadFields(); });
    });
}

function renderFieldHtml(f) {
    if (f.type === 'section') return '<div class="section-div">' + escHtml(f.label||'') + '</div>';
    if (f.type === 'html')    return '<div style="margin-bottom:8px">' + (f.label||'') + '</div>';
    if (!f.key) return '';
    var val = pmValues[f.key] !== undefined ? pmValues[f.key] : '';
    var labelHtml = '<div class="values-label">' + escHtml(f.label||f.key) + '<span class="values-key">' + escHtml(f.key) + '</span></div>';
    var inputHtml = '';
    if (f.type === 'boolean') {
        inputHtml = '<input type="checkbox" data-vkey="' + escHtml(f.key) + '" ' + ((val==='true'||val===true)?'checked':'') + ' style="width:14px;height:14px;cursor:pointer" onchange="pmValuesSet(\'' + escHtml(f.key) + '\',this.checked?\'true\':\'false\')">';
    } else if (f.type === 'password') {
        inputHtml = '<input class="values-input" type="password" data-vkey="' + escHtml(f.key) + '" value="' + escHtml(val) + '" oninput="pmValuesSet(\'' + escHtml(f.key) + '\',this.value)" autocomplete="new-password">';
    } else if (f.type === 'file') {
        var fid = 'fp_' + escHtml(f.key);
        inputHtml = '<div style="display:flex;gap:6px;align-items:center">'
            + '<input class="values-input" data-vkey="' + escHtml(f.key) + '" id="' + fid + '_text" value="' + escHtml(val) + '" oninput="pmValuesSet(\'' + escHtml(f.key) + '\',this.value)" placeholder="path..." style="flex:1">'
            + '<input type="file" id="' + fid + '_picker" style="display:none" onchange="(function(el){var t=document.getElementById(\'' + fid + '_text\');if(el.files[0]){t.value=el.files[0].path||el.files[0].name;pmValuesSet(\'' + escHtml(f.key) + '\',t.value);}})(this)">'
            + '<button class="btn sm" onclick="document.getElementById(\'' + fid + '_picker\').click()" style="flex-shrink:0;white-space:nowrap">Browse</button>'
            + '</div>';
    } else if (f.type === 'select') {
        // Пустой вариант из списка не выбрасываем: в шаблонах он значащий.
        // simroute.bolt.lgn на пустом proxy_iso подставляет location, и без
        // пустого пункта выбрать этот путь в интерфейсе нечем.
        var opts = (f.options||'').trim()
            ? f.options.split(',').map(function(o){return o.trim();})
            : [];
        inputHtml = '<select class="values-input" data-vkey="' + escHtml(f.key) + '" onchange="pmValuesSet(\'' + escHtml(f.key) + '\',this.value)">'
            + opts.map(function(o){return '<option value="'+escHtml(o)+'"'+(o===val?' selected':'')+'>'+escHtml(o)+'</option>';}).join('') + '</select>';
    } else if (f.type === 'multiselect') {
        var opts    = (f.options||'').split(',').map(function(o){return o.trim();}).filter(Boolean);
        var selected = val ? val.split(',').map(function(v){return v.trim();}) : [];
        inputHtml = '<select class="values-input" multiple data-vkey="' + escHtml(f.key) + '" style="height:auto;min-height:60px" onchange="pmValuesSet(\'' + escHtml(f.key) + '\',[].slice.call(this.selectedOptions).map(function(o){return o.value;}).join(\',\'))">'
            + opts.map(function(o){return '<option value="'+escHtml(o)+'"'+(selected.indexOf(o)>=0?' selected':'')+'>'+escHtml(o)+'</option>';}).join('') + '</select>';
    } else {
        inputHtml = '<input class="values-input" data-vkey="' + escHtml(f.key) + '" value="' + escHtml(val) + '" oninput="pmValuesSet(\'' + escHtml(f.key) + '\',this.value)">';
    }
    return '<div class="values-field">' + labelHtml + inputHtml + '</div>';
}

var vmActiveTab = 0;
function renderValues() {
    var body = document.getElementById('valuesBody');
    if (!pmSchema.length) { body.innerHTML = '<div class="pm-hint">No fields. Add them in the Schema column.</div>'; return; }
    var groups = [], current = {label:null, fields:[]};
    pmSchema.forEach(function(f) {
        if (f.type === 'tab') { groups.push(current); current = {label:f.label||('Tab '+(groups.length+1)), fields:[]}; }
        else current.fields.push(f);
    });
    groups.push(current);
    if (groups.length > 1 && groups[0].label === null && groups[0].fields.length === 0) groups.shift();
    var hasTabs = groups.length > 1 || groups[0].label !== null;
    if (!hasTabs) { body.innerHTML = groups[0].fields.map(renderFieldHtml).join(''); return; }
    if (vmActiveTab >= groups.length) vmActiveTab = 0;
    var tabBar = '<div style="display:flex;border-bottom:1px solid var(--border);margin-bottom:10px">'
        + groups.map(function(g,i) {
            var a = i === vmActiveTab;
            return '<div onclick="vmSwitchTab('+i+')" style="padding:6px 14px;font-size:11px;cursor:pointer;color:'+(a?'var(--accent)':'var(--text2)')+';border-bottom:2px solid '+(a?'var(--accent)':'transparent')+'">' + escHtml(g.label||'General') + '</div>';
        }).join('') + '</div>';
    body.innerHTML = tabBar + groups[vmActiveTab].fields.map(renderFieldHtml).join('');
}
function vmSwitchTab(idx) {
    _collectValues();
    vmActiveTab = idx; renderValues();
}
function pmValuesSet(key, val) { pmValues[key] = val; refreshPayloadPreview(); }

// ── Polling ───────────────────────────────────────────────────────────────────

setInterval(function() {
    if (document.hidden) return;
    refreshServerTree();
    loadList().catch(function(e) {
        if (e.name !== 'AbortError' && window.TaskerBridge && window.TaskerBridge.remote())
            window.TaskerBridge.status('Offline · ' + e.message);
    });
}, 3000);
if (document.getElementById?.('headerStats')) loadResources();
setInterval(loadResources, 5000);
setInterval(refreshMachineStats, 5000);

window.addEventListener('resize', function() {
    var topPanel = document.getElementById('detailPanel');
    var botPanel = document.getElementById('bottomPanels');
    var rightCol = document.getElementById('rightCol');
    var hResizer = document.getElementById('hResizer');
    if (!topPanel || !botPanel || !botPanel.style.display || botPanel.style.display === 'none') return;
    if (topPanel.style.flex === 'none' || topPanel.style.height) {
        topPanel.style.height = Math.max(100, rightCol.clientHeight - (hResizer.offsetHeight||0) - botPanel.offsetHeight) + 'px';
    }
});

// Системный диалог выбора пути. Из страницы полный путь получить нельзя —
// браузер отдаёт только имя файла, — поэтому диалог открывает само приложение,
// а сюда возвращается уже абсолютный путь. Отмена приходит пустой строкой и
// поле не трогает.
async function onScriptPathChange() {
    captureTaskDraft();
    markTaskDirty();
    if (!taskDraft) return;
    var draft = taskDraft;
    var prev = schedules.find(function(s) { return s.id === draft.id; }) || {};
    await prepareScriptPayload(draft, prev.script_path || '');
    if (taskDraft && taskDraft.id === draft.id && taskDraft.script_path === draft.script_path
        && taskDraft._scriptPayload === draft._scriptPayload) {
        taskDraft.payload_schema = draft.payload_schema;
        taskDraft.payload_values = draft.payload_values;
        taskDraft._scriptPayloadLoaded = draft._scriptPayloadLoaded;
    }
}

// Keep path and payload in the same Settings save; never persist a new payload
// against the old script while its path is still an unsaved edit.
async function prepareScriptPayload(draft, oldPath) {
    if (!draft) return true;
    var path = (draft.script_path || '').trim();
    if (draft.executor === 'bas') {
        if (path !== (draft._basPath ?? oldPath.trim())) draft.payload_values = '{}';
        draft._basPath = path;
        draft.payload_schema = '[]';
        return true;
    }
    var request = draft._scriptPayload;
    if (request && request.path === path && draft._scriptPayloadLoaded === request) return true;
    if (!request && path === oldPath.trim()) return true;
    if (!request || request.path !== path) {
        draft.payload_schema = '';
        draft.payload_values = '';
        request = { path: path };
        draft._scriptPayload = request;
        request.promise = (async function() {
            if (!path || draft.executor !== 'python') return { schema: '', values: '' };
            try {
                var res = await taskerFetch('/tasker/script-params?path=' + encodeURIComponent(path)
                    + '&venv=' + (draft.use_venv === 'true'));
                var data = await res.json();
                if (!res.ok || !data.ok) throw new Error('[' + (data.step || 'error') + '] ' + (data.error || 'Cannot read script parameters'));
                var r = schemaFromScriptParams([], {}, data.params);
                return { schema: JSON.stringify(r.schema), values: JSON.stringify(r.values) };
            } catch(e) { Dialog.error(e.message); return null; }
        })();
    }
    var result = await request.promise;
    if (draft._scriptPayload !== request || (draft.script_path || '').trim() !== path) return false;
    if (!result) { draft._scriptPayload = null; return false; }
    draft.payload_schema = result.schema;
    draft.payload_values = result.values;
    draft._scriptPayloadLoaded = request;
    return true;
}

function pickPath(mode) {
    var field = document.getElementById('f_script_path');
    var exec  = (document.getElementById('f_executor') || {}).value || '';
    var taskId = selectedId;

    var extByExec = {
        'bas': 'bas', 'xml': 'xml', 'csx': 'csx',
        'python': 'py', 'node': 'js', 'ts-node': 'js', 'ps1': 'ps1',
        'exe': 'exe', 'cmd': 'cmd', 'bat': 'cmd', 'bash': 'sh'
    };

    var url = '/tasker/pick?mode=' + encodeURIComponent(mode)
            + '&ext=' + encodeURIComponent(extByExec[exec] || '')
            + '&start=' + encodeURIComponent(field.value || '');

    taskerFetch(url)
        .then(function(r) { return r.json(); })
        .then(function(d) {
            if (!d.ok)   { alert('Could not open the dialog: ' + (d.error || '')); return; }
            if (d.path && selectedId === taskId) {
                var currentField = document.getElementById('f_script_path');
                if (currentField) { currentField.value = d.path; onScriptPathChange(); }
            }
        })
        .catch(function(e) { alert('Could not open the dialog: ' + e); });
}
