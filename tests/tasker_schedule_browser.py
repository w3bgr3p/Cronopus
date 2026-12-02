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
            "schedule_mode": "zp", "enabled": "false", "status": "idle"}
    saves = []

    def respond(route):
        path = urlsplit(route.request.url).path
        if path == "/tasker/list":
            route.fulfill(json=[task])
        elif path == "/tasker/save":
            fields = json.loads(route.request.post_data)
            saves.append(fields)
            task.update(fields)
            route.fulfill(json={"ok": True, "id": task["id"]})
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
    page.evaluate("selectRow('fixture', false, 'schedule')")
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

    task["enabled"] = "true"
    page.evaluate("loadList()")
    expect(checkbox).not_to_be_checked()
    assert not saves
    with page.expect_response(lambda response: response.url.endswith("/tasker/save")):
        page.get_by_role("button", name="Save", exact=True).click()
    assert saves[-1]["enabled"] == "false"
    expect(page.locator('.dtab[data-tab="execution"]')).to_have_class("dtab active")
    page.get_by_text("Schedule", exact=True).click()
    expect(checkbox).not_to_be_checked()
    task["enabled"] = "true"
    page.evaluate("loadList()")
    expect(checkbox).to_be_checked()
    checkbox.press("Space")
    expect(checkbox).not_to_be_checked()
    print("Schedule switch, status text, refresh, and Save passed in Edge.")
