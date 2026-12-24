import json
import os
from pathlib import Path
import sys
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright, expect

root = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[1] / "wwwroot"
live_url = os.getenv("TASKER_TEST_URL")
url = live_url or "http://cronopus.test/tasker.html"

with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel=os.getenv("PLAYWRIGHT_CHANNEL", "msedge"))
    page = browser.new_page()
    task = {"id": "fixture", "name": "Schedule fixture", "executor": "python",
            "schedule_mode": "zp", "enabled": "false", "status": "idle",
            "schedule_json": json.dumps({"repeat": {"mode": "pause", "min": 2, "max": 3}})}
    saves = []
    payload_saves = []
    previews = []

    def respond(route):
        path = urlsplit(route.request.url).path
        if path == "/tasker/list":
            route.fulfill(json=[task])
        elif path == "/tasker/payload":
            if route.request.method == "POST":
                payload_saves.append(route.request.post_data_json)
                route.fulfill(json={"ok":True})
            else:
                route.fulfill(json={"schema":json.dumps([{"type":"text","key":"city","label":"City"}]),"values":"{}"})
        elif path == "/tasker/script-params":
            route.fulfill(json={"bas":{"resources":[{"name":"X","defaultValue":"2","type":"String","editable":True}]}})
        elif path == "/tasker/save":
            fields = json.loads(route.request.post_data)
            saves.append(fields)
            task.update(fields)
            route.fulfill(json={"ok": True, "id": task["id"]})
        elif path == "/tasker/schedule-preview":
            previews.append(json.loads(json.loads(route.request.post_data)["schedule_json"]))
            route.fulfill(json={"ok": True, "times": ["2026-12-07 12:00:30"]})
        elif path == "/tasker.html" or path.startswith(("/js/", "/css/")):
            if live_url and urlsplit(route.request.url).netloc == urlsplit(live_url).netloc:
                route.continue_()
                return
            file = root / path.lstrip("/")
            if file.is_file():
                route.fulfill(path=file)
            else:
                route.fulfill(status=404)
        else:
            route.fulfill(json=[])

    page.route("**/*", respond)
    page.goto(url)
    page.locator("#listScroll").get_by_text(task["name"], exact=True).wait_for()
    page.evaluate("selectRow('fixture', false, 'execution')")
    expect(page.locator(".scheduler-card #inlineSchedule")).to_be_visible()
    page.evaluate("window.originalEditor = document.getElementById('inlineSchedule')")
    task["runs_total"] = "3"
    page.evaluate("loadList()")
    assert page.evaluate("originalEditor === document.getElementById('inlineSchedule')")
    page.locator("#f_max_threads").fill("5")
    page.locator("#f_on_overlap").select_option("parallel")
    page.locator("#f_timeout_seconds").fill("125")
    assert not saves
    expect(page.locator('#inlineSchedule .bulk-save')).to_have_count(0)
    page.locator('.dtab[data-tab="settings"]').click()
    expect(page.locator("#f_max_threads")).to_have_count(0)
    assert saves == [{"id":"fixture","max_threads":"5","on_overlap":"parallel","timeout_seconds":"125"}]
    page.locator('.dtab[data-tab="execution"]').click()
    expect(page.locator("#f_max_threads")).to_have_value("5")
    expect(page.locator("#f_on_overlap")).to_have_value("parallel")
    expect(page.locator("#f_timeout_seconds")).to_have_value("125")
    minimum = page.locator("#z_repeat_min")
    maximum = page.locator("#z_repeat_max")
    expect(minimum).to_have_value("2")
    expect(maximum).to_have_value("3")
    minimum.fill("0.25")
    maximum.fill("0.5")
    page.get_by_role("button", name="Preview", exact=True).click()
    expect(page.locator("#schedulePreview")).to_contain_text("12:00:30")
    page.get_by_role("button", name="Preview", exact=True).click()
    expect(page.locator("#schedulePreview")).to_be_empty()
    assert len(previews) == 1
    repeat = {"mode": "pause", "min": 0.25, "max": 0.5}
    assert previews[-1]["repeat"] == repeat
    checkbox = page.locator("#f_enabled")
    slider = page.locator(".schedule-status-toggle .slider")
    expect(checkbox).not_to_be_checked()

    slider.scroll_into_view_if_needed()
    bounds = slider.bounding_box()
    page.mouse.move(bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2)
    page.mouse.down()
    task["status"] = "running"
    task["runs_total"] = "1"
    page.evaluate("loadList()")
    page.mouse.up()
    click_survived = checkbox.is_checked()

    label = page.locator(".schedule-status-toggle .t2-label:visible")
    bounds = label.bounding_box()
    page.mouse.click(bounds["x"] + bounds["width"] / 2, bounds["y"] + bounds["height"] / 2)
    label_works = checkbox.is_checked() != click_survived
    assert click_survived and label_works, (
        f"Click survives runtime refresh: {click_survived}. Status text toggles: {label_works}."
    )

    page.evaluate("loadList()")
    expect(checkbox).not_to_be_checked()
    assert len(saves) == 1
    with page.expect_response(lambda response: response.url.endswith("/tasker/save")):
        page.locator("#f_max_threads").focus()
    assert "max_threads" not in saves[-1]
    assert json.loads(saves[-1]["schedule_json"])["repeat"] == repeat
    expect(page.locator('.dtab[data-tab="execution"]')).to_have_class("dtab active")
    expect(page.locator('.dtab[data-tab="schedule"]')).to_have_count(0)
    expect(minimum).to_have_value("0.25")
    expect(maximum).to_have_value("0.5")
    expect(checkbox).not_to_be_checked()
    task["enabled"] = "true"
    page.evaluate("loadList()")
    expect(checkbox).to_be_checked()
    checkbox.press("Space")
    expect(checkbox).not_to_be_checked()
    with page.expect_response(lambda response: response.url.endswith("/tasker/save")):
        page.locator('.tasks-overview-button').click()
    expect(page.locator('#taskOverview')).to_be_visible()
    assert saves[-1] == {"id":"fixture","enabled":"false"}
    page.evaluate("selectRow('fixture', false, 'settings')")
    expect(page.locator('#settingsForm .bulk-save')).to_have_count(0)
    page.locator('#f_name').fill('Renamed fixture')
    page.locator('.dtab[data-tab="payload"]').click()
    field = page.locator('[data-vkey=city]')
    expect(field).to_be_visible()
    assert saves[-1] == {"id":"fixture","name":"Renamed fixture"}, saves[-1]
    field.fill("Cancun")
    assert not payload_saves
    page.locator('.dtab[data-tab="execution"]').click()
    expect(page.locator('#inlineSchedule')).to_be_visible()
    assert len(payload_saves)==1 and json.loads(payload_saves[0]["values"])["city"]=="Cancun"
    task.update(executor="bas",script_path="fixture.xml",payload_values="{}")
    page.evaluate("loadList()")
    page.locator('.dtab[data-tab="payload"]').click()
    page.locator('[data-resource="X"]').fill("7")
    page.locator('.dtab[data-tab="execution"]').click()
    expect(page.locator('#inlineSchedule')).to_be_visible()
    assert len(payload_saves)==2 and json.loads(payload_saves[1]["values"])["X"]=="7"
    page.unroute_all(behavior="wait")
    browser.close()
    print("Execution, Settings, Payload and BAS autosave, Preview toggle and deselection passed in Edge.")
