import re
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1] / 'wwwroot'
html = re.sub(r'<script\b[^>]*>.*?</script>', '', (root / 'tasker.html').read_text('utf-8'), flags=re.S)
with sync_playwright() as p:
    browser = p.chromium.launch(channel="msedge")
    page = browser.new_page(viewport={'width': 1510, 'height': 950})
    page.set_content(html)
    for href in re.findall(r'<link[^>]+href="(/[^"?]+\.css)(?:\?[^"]*)?"', html):
        page.add_style_tag(content=(root / href.lstrip('/')).read_text('utf-8'))
    page.evaluate('''() => {
        window.fetch = () => new Promise(() => {});
        window.setInterval = () => 0;
    }''')
    page.add_script_tag(content=(root / 'js/icons.js').read_text('utf-8'))
    page.add_script_tag(content=(root / 'js/tasker.js').read_text('utf-8'))
    page.evaluate('''async () => {
        installTaskAutosave();
        schedules = [{id:'sample', name:'Payload sample', executor:'exe', script_path:'sample.exe'}];
        selectedId = 'sample'; selectedIds = new Set(['sample']);
        taskerFetch = async (url, opts) => {
            if (url.startsWith('/tasker/payload?')) return {ok:true,json:async()=>({
                schema:JSON.stringify([{key:'url',label:'URL',type:'text'}, {key:'headless',type:'boolean'}]),
                values:JSON.stringify({url:'https://example.com',headless:'true'})})};
            if (url === '/tasker/payload') window.savedPayload = JSON.parse(opts.body);
            return {ok:true,json:async()=>({ok:true,command:'sample.exe --url example.com --headless'})};
        };
        showDetailHeader(schedules[0]); activeTab='payload'; setActiveTab('payload');
        await renderPayloadTab(schedules[0]);
    }''')
    assert page.locator('#payloadOverlay').count() == 0
    page.locator('[data-vkey="url"]').fill('typed-value')
    page.locator('#schemaBody input[placeholder="Label"]').first.fill('Address')
    assert page.locator('#valuesBody').inner_text().find('Address') >= 0
    assert page.locator('[data-vkey="url"]').input_value() == 'typed-value'
    page.locator('.dtab[data-tab="settings"]').click()
    page.locator('.dtab[data-tab="payload"]').click()
    assert page.locator('[data-vkey="url"]').input_value() == 'typed-value'
    assert page.locator('#payloadEditor button', has_text='Save').count() == 0
    assert page.evaluate('JSON.parse(savedPayload.values).url') == 'typed-value'
    assert page.locator('#payloadEditor').is_visible()
    for theme in ('hyper', 'graphite', 'hyper-light', 'graphite-light'):
        page.evaluate('theme => document.documentElement.dataset.theme=theme', theme)
        for width in (600, 1024, 1510):
            page.set_viewport_size({'width': width, 'height': 950})
            values = page.locator('.payload-column').nth(0).bounding_box()
            schema = page.locator('.payload-column').nth(1).bounding_box()
            if width == 1510:
                assert abs(values['y'] - schema['y']) < 1
                assert values['x'] + values['width'] <= schema['x']
            assert page.locator('#payloadEditor').evaluate('(el)=>el.scrollWidth<=el.clientWidth+1')
            print(f'PASS {theme} {width}: layout and no editor overflow')
    proof = Path('.superpowers/payload-tab')
    proof.mkdir(parents=True, exist_ok=True)
    page.screenshot(path=str(proof / 'payload.png'))
    browser.close()
