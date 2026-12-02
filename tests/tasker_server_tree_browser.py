import os
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

root = Path(os.environ["TASKER_TEST_ASSETS"]) if "TASKER_TEST_ASSETS" in os.environ else Path(__file__).resolve().parents[1] / "wwwroot"
live_base = os.getenv("TASKER_TEST_BASE")
settings = {}
connections = [{"id": node, "name": name} for node, name in
               [("alpha", "Alpha"), ("beta", "Beta"), ("empty", "Empty host"), ("offline", "Offline host")]]
tasks = {node: {"id": "same", "name": name, "executor": "python", "schedule_mode": "off",
                "enabled": "false", "status": "idle", "_revision": node}
         for node, name in [("", "Local job"), ("alpha", "Alpha job"), ("beta", "Beta job")]}
actions = []
updates = {}


def respond(route):
    request = route.request
    path = urlsplit(request.url).path
    if path == "/config/ui":
        if request.method == "POST":
            settings.update(request.post_data_json)
        return route.fulfill(json=settings)
    if path == "/bridge-local/connections":
        return route.fulfill(json=connections)
    if path == "/tasker/list":
        return route.fulfill(json=[tasks[""]])
    if path.startswith("/bridge-local/"):
        _, _, node, _, operation = path.split("/", 4)
        if node == "offline":
            return route.fulfill(status=503, json={"error": "Unreachable"})
        if operation == "tasks":
            return route.fulfill(json={"items": [tasks[node]] if node in tasks else [], "change_cursor": "start"})
        if operation == "changes":
            return route.fulfill(json={"items": updates.pop(node, []), "next_cursor": "start"})
        if operation == "tasker/detail":
            return route.fulfill(json=tasks[node])
        if request.method == "POST" and operation == "tasker/run":
            actions.append((node, request.post_data_json["id"]))
            return route.fulfill(json={"ok": True})
        return route.fulfill(json={"items": []} if operation.startswith("tasks/") else [])
    file = root / path.lstrip("/")
    if path == "/config":
        file = root / "config.html"
    if request.method == "GET" and file.is_file():
        return route.continue_() if live_base else route.fulfill(path=file)
    return route.fulfill(json=[])


with sync_playwright() as playwright:
    browser = playwright.chromium.launch(channel=os.getenv("PLAYWRIGHT_CHANNEL", "msedge"))
    page = browser.new_page()
    page.route("**/*", respond)
    base = live_base or "http://localhost"
    page.goto(base + "/config.html")
    page.get_by_role("button", name="Interface", exact=True).click()
    setting = page.get_by_role("checkbox", name="Show servers in task tree")
    expect(setting).not_to_be_checked()
    with page.expect_response(lambda response: response.url.endswith("/config/ui") and response.request.method == "POST"):
        setting.check()
    assert settings["taskerShowServerTree"] is True

    page.goto(base + "/tasker.html")
    tree = page.locator("#listScroll")
    for name in ("Local job", "Alpha job", "Beta job", "Offline host"):
        expect(tree.get_by_text(name, exact=True)).to_be_visible()
    expect(tree.get_by_text("Offline", exact=True)).to_be_visible()
    expect(page.locator("#bridgeNode")).to_be_hidden()
    for theme in ("graphite", "graphite-light"):
        page.evaluate("theme => document.documentElement.dataset.theme = theme", theme)
        assert tree.locator(".tasker-server").first.evaluate("el => el.scrollWidth === el.clientWidth")

    tree.get_by_text("Alpha job", exact=True).click()
    expect(page.locator("#detailTitle")).to_have_text("Alpha job")
    tree.get_by_text("Beta job", exact=True).click()
    expect(page.locator("#detailTitle")).to_have_text("Beta job")
    with page.expect_response(lambda response: response.url.endswith("/tasker/run")):
        page.locator('#detailActions [data-action="run"]').click()
    assert actions == [("beta", "same")], actions
    expect(tree.locator(".schedule-row.active")).to_have_count(1)
    expect(tree.locator(".schedule-row.active")).to_have_attribute("data-server", "beta")

    page.locator('.dtab[data-tab="settings"]').click()
    page.locator("#f_name").fill("Draft on Beta")
    tree.get_by_text("Local job", exact=True).click()
    page.get_by_role("button", name="Stay", exact=True).click()
    expect(page.locator("#f_name")).to_have_value("Draft on Beta")
    tree.get_by_text("Local job", exact=True).click()
    page.get_by_role("button", name="Discard", exact=True).click()
    expect(page.locator("#detailTitle")).to_have_text("Local job")

    extra = dict(tasks["beta"], id="extra", name="Beta new task")
    updates["beta"] = [{"kind": "upsert", "task": extra}]
    expect(tree.get_by_text(extra["name"], exact=True)).to_be_visible(timeout=10000)

    tree.get_by_role("button", name="Empty host", exact=True).click()
    expect(tree.get_by_role("button", name="Empty host", exact=True)).to_have_attribute("aria-pressed", "true")
    page.get_by_role("button", name="+ New", exact=True).click()
    expect(page.locator("#detailTitle")).to_have_text("New task")
    assert page.evaluate("TaskerBridge.context().nodeId") == "empty"

    tree.get_by_role("button", name="Collapse Alpha", exact=True).click()
    expect(tree.get_by_text("Alpha job", exact=True)).to_have_count(0)
    page.locator("#searchInput").fill("Alpha job")
    expect(tree.get_by_text("Alpha job", exact=True)).to_be_visible()
    expect(tree.get_by_text("Beta job", exact=True)).to_have_count(0)
    page.locator("#searchInput").clear()
    expect(tree.get_by_text("Alpha job", exact=True)).to_have_count(0)
    expect(tree.get_by_text("Local job", exact=True)).to_be_visible()

    page.goto(base + "/config.html")
    page.get_by_role("button", name="Interface", exact=True).click()
    expect(setting).to_be_checked()
    with page.expect_response(lambda response: response.url.endswith("/config/ui") and response.request.method == "POST"):
        setting.uncheck()
    assert settings["taskerShowServerTree"] is False
    page.goto(base + "/tasker.html")
    expect(page.locator("#bridgeNode")).to_be_visible()
    expect(tree.get_by_text("Beta job", exact=True)).to_have_count(0)
    print("Tasker server tree, setting, isolation, collapse, search and dropdown passed in Edge.")
