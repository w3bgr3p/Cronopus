const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');

function load() {
    const c = { document: { addEventListener() {}, getElementById() { return null; } },
        window: { addEventListener() {} }, fetch: () => new Promise(() => {}),
        setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {} };
    vm.createContext(c);
    vm.runInContext(fs.readFileSync('wwwroot/js/tasker.js', 'utf8'), c);
    vm.runInContext(fs.readFileSync('wwwroot/js/tasker-overview.js', 'utf8'), c);
    c.schedules = [
        { id: 'large', name: 'Heavy', runs_total: '100', runs_success: '90' },
        { id: 'small', name: 'Unreliable', runs_total: '10', runs_success: '2' },
        { id: 'new', name: '<new>', runs_total: '0', runs_success: '0' }
    ];
    return c;
}

test('failure count and failure rate rank different tasks without fabricating runs', () => {
    const c = load();
    let items = c.taskOverviewItems('failures');
    assert.equal(items[0].id, 'large');
    assert.equal(items[0].value, 10);
    items = c.taskOverviewItems('failureRate');
    assert.equal(items[0].id, 'small');
    assert.equal(items[0].value, 80);
    assert.equal(items.find(i => i.id === 'new').value, null);
    assert.match(c.renderTaskOverview(), /&lt;new&gt;/);
    assert.doesNotMatch(c.renderTaskOverview(), /NaN|Infinity/);
});

test('resource areas use task process trees and distinguish zero, warming up and in-process', () => {
    const c = load();
    c._resources = { Tasks: {
        large: { Processes: 12, Instances: 2, MemoryMB: 1200, CpuPct: 0 },
        small: { Processes: 2, Instances: 1, MemoryMB: 400, CpuPct: -1 },
        new: { Processes: 0, Instances: 1, MemoryMB: 0, CpuPct: -1 }
    } };
    let items = c.taskOverviewItems('memory');
    assert.equal(items[0].id, 'large');
    assert.equal(items[0].value, 1200);
    assert.equal(items.find(i => i.id === 'new').value, null);
    items = c.taskOverviewItems('cpu');
    assert.equal(items.find(i => i.id === 'large').value, 0);
    assert.equal(items.find(i => i.id === 'small').value, null);
    c._resources = null;
    assert.ok(c.taskOverviewItems('memory').every(i => i.value === null));
});

test('overview follows visible nodes even with the tree off and duplicate task IDs', () => {
    const c = load();
    c.window.TaskerBridge = { context:()=>({nodeId:''}), connections:()=>[{id:'remote',name:'Remote'}] };
    c.loadedTaskServer = '';
    c.showServerTree = false;
    c.serverSnapshots.set('remote', {
        items:[{id:'large',name:'copy',runs_total:10,runs_success:3}],
        resources:{Tasks:{large:{Processes:1,MemoryMB:42}}}
    });
    assert.equal(c.taskOverviewItems('failures').filter(i=>i.id==='large').length,2);
    c.hiddenOverviewNodes.add('');
    assert.equal(c.taskOverviewItems('failures')[0].value,7);
    assert.equal(c.taskOverviewItems('memory')[0].value,42);
    c.hiddenOverviewNodes.add('remote');
    assert.equal(c.taskOverviewItems('memory').length,0);
});

test('map partitions area proportionally and preserves small and zero tasks for navigation', () => {
    const c = load();
    const tiles = c.taskMapLayout([{ value: 3 }, { value: 1 }]);
    assert.ok(Math.abs(tiles[0].width * tiles[0].height / 420000 - .75) < 1e-9);
    assert.ok(tiles.every(t => t.width > 0 && t.height > 0));
    const html = c.renderTaskOverview();
    for (const id of ['large', 'small', 'new']) assert.ok(html.includes('data-task-id="' + id + '"'));
    assert.match(html, /Stored attempt counters/);
    assert.match(html, /task-map-tile/);
});
