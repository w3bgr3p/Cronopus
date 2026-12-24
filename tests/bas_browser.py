import sys
from playwright.sync_api import sync_playwright,expect
with sync_playwright() as p:
    browser=p.chromium.launch()
    page=browser.new_page(viewport={'width':1400,'height':950})
    page.set_default_timeout(6000)
    page.route('https://cdnjs.cloudflare.com/**',lambda route:route.abort())
    errors=[]
    page.on('pageerror',lambda e:errors.append(str(e)))
    page.goto(sys.argv[1])
    page.locator('.schedule-row').filter(has_text='Fixture').first.click()
    page.locator('.dtab[data-tab=payload]').click()
    field=page.locator('[data-resource=X]')
    expect(field).to_be_visible()
    field.fill('9')
    page.locator('[data-resource-row=X] button').click()
    expect(field).to_have_value('2')
    field.fill('7')
    with page.expect_response('**/tasker/payload') as saved:
        page.locator('.dtab[data-tab=execution]').click()
    assert saved.value.json()['ok']
    page.reload()
    page.locator('.schedule-row').filter(has_text='Fixture').first.click()
    page.locator('.dtab[data-tab=payload]').click()
    expect(field).to_have_value('7')
    page.locator('#loadResources').click()
    expect(page.locator('[data-resource=Y]')).to_have_value('3')
    page.locator('#bridgeNode').select_option(index=1)
    page.wait_for_timeout(800)
    page.locator('.schedule-row').filter(has_text='Fixture').first.click()
    page.locator('.dtab[data-tab=payload]').click()
    expect(field).to_have_value('7')
    assert not errors,errors
    print('PASS BAS Tasker resource reset, save and reload')
    browser.close()
