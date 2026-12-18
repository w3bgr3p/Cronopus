async function renderBasPayload(task) {
    const body = document.getElementById('detailBody');
    const path = task.script_path || '';
    const existing = document.getElementById('basPayload');
    if (existing && existing.dataset.task === task.id && existing.dataset.path === path &&
        existing.dataset.version === (task.edit_version || '')) return;
    body.replaceChildren(document.getElementById('basPayloadTemplate').content.cloneNode(true));
    const editor = document.getElementById('basPayload');
    editor.dataset.task = task.id;
    editor.dataset.path = path;
    editor.dataset.version = task.edit_version || '';
    const status = editor.querySelector('#resourceStatus');
    const json = editor.querySelector('#basValues');
    const save = editor.querySelector('#saveBas');
    const reload = editor.querySelector('#loadResources');
    const form = new BasResourceForm(editor.querySelector('#resourceFields'), json, status);
    const context = _taskerContext();
    const current = () => editor.isConnected && _taskerCurrent(context);
    function capture() {
        if (!current()) return;
        markTaskDirty();
        taskDraft.payload_values = json.value;
        taskDraft._basPath = path;
    }
    async function load() {
        reload.disabled = true;
        save.disabled = true;
        status.textContent = 'Reading XML…';
        try {
            if (!path) throw new Error('Choose a BAS XML file in Settings.');
            if (!json.value && task.id && task.payload_values === undefined) {
                const response = await taskerFetch('/tasker/payload?id=' + encodeURIComponent(task.id));
                const payload = await response.json();
                if (!response.ok) throw new Error(payload.error || 'Cannot read overrides');
                json.value = payload.values || '{}';
            }
            if (!json.value) json.value = task.payload_values || '{}';
            const response = await taskerFetch('/tasker/script-params?executor=bas&path=' + encodeURIComponent(path));
            const data = await response.json();
            if (!current()) return;
            if (!response.ok || !data.bas) throw new Error(data.error || 'Cannot read BAS resources');
            form.load(data.bas);
            save.disabled = false;
        } catch (error) {
            if (current()) status.textContent = error.message;
        } finally {
            reload.disabled = false;
        }
    }
    editor.addEventListener('input', event => {
        if (event.target !== form.advanced) capture();
    });
    editor.addEventListener('click', event => {
        if (event.target.closest('.resource-footer button')) capture();
    });
    reload.onclick = load;
    save.onclick = async () => {
        try {
            form.values();
            capture();
            save.disabled = true;
            await saveSchedule(task.id);
        } catch (error) { status.textContent = error.message; }
        finally { save.disabled = false; }
    };
    await load();
}
