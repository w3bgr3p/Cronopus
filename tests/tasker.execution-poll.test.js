const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function load() {
    const requests = [], timers = new Map();
    let elements = {}, nextTimer = 0;
    const body = {}, header = {};
    Object.defineProperty(body, 'innerHTML', { set(html) {
        elements = {};
        for (const [, id] of html.matchAll(/id="([^"]+)"/g))
            elements[id] = { innerHTML: '', textContent: '', style: {} };
    } });
    const c = { console, document: { addEventListener() {}, querySelectorAll() { return []; },
        getElementById: id => id === 'detailBody' ? body : id === 'headerStats' ? header : elements[id] || null },
        window: { addEventListener() {} },
        setInterval(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
        clearInterval(id) { timers.delete(id); }, setTimeout() {}, clearTimeout() {},
        fetch(url) { return new Promise(resolve => requests.push({ url,
            reply(data) { resolve({ json: async () => data }); } })); },
    };
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../wwwroot/js/tasker.js'), 'utf8'), c);
    c.triggerLabel = () => 'daily'; c.scheduleHeld = () => false;
    c.refreshExecutionCommand = () => {};
    function render(id, threads = 4) {
        c.selectedId = id; c.activeTab = 'execution';
        c.renderExecution({ id, status: 'running', max_threads: String(threads) });
    }
    return { c, requests, timers, render, header, el: id => elements[id] };
}
const flush = () => new Promise(setImmediate);
const instances = n => Array.from({ length: n }, (_, i) => ({ runId: 'run' + i, uptimeSec: '1', memoryMB: '50' }));

test('single-thread execution shows the active instance alongside process stats', async () => {
    const h = load();
    h.c._resources = { InstanceDetails: {} };
    h.render('single', 1);
    assert.ok(h.el('procPid') && h.el('instancesCard'));
    h.requests.find(r => r.url.includes('/instances')).reply([
        { ...instances(1)[0], pid: '52024', processes: '2' }
    ]);
    await flush();
    assert.equal(h.el('instancesCount').textContent, '1');
    assert.match(h.el('instancesList').innerHTML, /PID 52024.*2 proc/);
});

test('late instances from another task cannot overwrite the four current threads', async () => {
    const h = load();
    h.render('other'); const old = h.requests.find(r => r.url.includes('/instances'));
    h.render('current');
    h.requests.find(r => r.url.endsWith('id=current') && r.url.includes('/instances')).reply(instances(4));
    await flush(); old.reply(instances(69)); await flush();
    assert.equal(h.el('instancesCount').textContent, '4');
    assert.equal((h.el('instancesList').innerHTML.match(/inst-row/g) || []).length, 4);
    assert.equal(h.c._instCache.other, undefined);
});

test('responses from an earlier render of the same task cannot replace current instances', async () => {
    const h = load(); h.render('current');
    const old = h.requests.find(r => r.url.includes('/instances'));
    h.render('current');
    h.requests.filter(r => r.url.includes('/instances')).at(-1).reply(instances(4));
    await flush(); old.reply(instances(2)); await flush();
    assert.equal(h.el('instancesCount').textContent, '4');
});

test('late process stats cannot change the new task or stop its polling', async () => {
    const h = load(); h.render('other', 1);
    const old = h.requests.find(r => r.url.includes('/process-stats'));
    h.render('current', 1); const timer = h.c._procStatsPoll;
    old.reply({ running: false }); await flush();
    assert.equal(h.c._procStatsPoll, timer);
    assert.ok(h.timers.has(timer));
    assert.equal(h.el('procPid').textContent, '');
});

test('late queue response cannot populate another task queue', async () => {
    const h = load(); h.render('other');
    const old = h.requests.find(r => r.url.includes('/queue'));
    h.render('current');
    h.requests.filter(r => r.url.includes('/queue')).at(-1).reply([]);
    await flush(); old.reply([{ status: 'pending', origin: 'manual' }]); await flush();
    assert.equal(h.el('queueCard').style.display, 'none');
    assert.equal(h.el('queueList').textContent, '');
});

test('instance memory comes from the same process-tree snapshot as task totals', async () => {
    const h = load();
    h.c._resources = { Tasks: { current: { MemoryMB: 1600, Instances: 2, Processes: 24 } },
        InstanceDetails: { current: [
            { RunId: 'run0', UptimeSec: 180, MemoryMB: 900, Processes: 13, InProcess: false },
            { RunId: 'run1', UptimeSec: 25, MemoryMB: 700, Processes: 11, InProcess: false }
        ] } };
    h.render('current');
    h.requests.find(r => r.url.includes('/instances')).reply(instances(2));
    await flush();
    const html = h.el('instancesList').innerHTML;
    assert.match(html, /900 MB/);
    assert.match(html, /700 MB/);
    assert.match(html, /13 proc/);
    assert.match(html, /11 proc/);
    assert.doesNotMatch(html, /50MB/);
});

test('one resource response refreshes instances, task total and header together', async () => {
    const h = load(); h.render('current');
    h.requests.find(r => r.url.includes('/resources')).reply({
        Instances: 2, Processes: 24, MemoryMB: 1600, CpuPct: 3,
        Tasks: { current: { Instances: 2, Processes: 24, MemoryMB: 1600, CpuPct: 3 } },
        InstanceDetails: { current: [
            { RunId: 'one', UptimeSec: 180, MemoryMB: 900, Processes: 13 },
            { RunId: 'two', UptimeSec: 25, MemoryMB: 700, Processes: 11 }
        ] }
    });
    await flush();
    assert.match(h.el('instancesList').innerHTML, /900 MB/);
    assert.match(h.el('procTotalMem').textContent, /1.6 GB.*2 inst.*24 proc/);
    assert.match(h.header.innerHTML, /1.6 GB/);
    // An independently sampled instance response cannot replace the snapshot's memory.
    h.requests.find(r => r.url.includes('/instances')).reply(instances(2));
    await flush();
    assert.match(h.el('instancesList').innerHTML, /700 MB/);
});
