"""Optional real Chromium smoke. Run from repo root, after generating migrations and building web."""
import json
import mimetypes
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

DIST = Path("dist").resolve()
ORIGIN = "https://app.invalid"
MENU = "AI connections and presets"


def run(backend, browser):
    def send(message):
        backend.stdin.write(json.dumps(message) + "\n")
        backend.stdin.flush()
        return json.loads(backend.stdout.readline())

    ctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True,
                              service_workers="block")
    session = json.loads(backend.stdout.readline())["session"]
    ctx.add_cookies([{"name": "wb_session", "value": session, "url": ORIGIN, "httpOnly": True}])
    page = ctx.new_page()
    fault = None
    writes = []
    foreign = []

    def intercept(route):
        req = route.request
        parsed = urlparse(req.url)
        if parsed.netloc != "app.invalid" or parsed.scheme != "https":
            foreign.append(parsed.netloc)
            return route.abort()
        path = parsed.path
        if path.startswith("/api/"):
            if req.method != "GET":
                writes.append((req.method, path))
            if path == "/api/ai/settings" and fault:
                if fault == "network":
                    return route.abort()
                if fault == 404:
                    return route.fulfill(status=404, content_type="text/html", body="<h1>Not found</h1>")
                return route.fulfill(status=fault, json={"error": "fixture"})
            response = send({"method": req.method, "url": req.url, "headers": req.all_headers(),
                             "body": req.post_data})
            return route.fulfill(content_type="application/json", **response)
        f = (DIST / path.lstrip("/")).resolve()
        assert f.is_relative_to(DIST)
        if not f.is_file():
            f = DIST / "index.html"
        return route.fulfill(path=f, content_type=mimetypes.guess_type(str(f))[0] or "application/octet-stream")

    ctx.route("**/*", intercept)
    page.goto(ORIGIN + "/settings")
    nav = page.get_by_role("navigation", name="Settings sections")
    expect(nav.get_by_role("link", name=MENU)).to_be_visible()
    expect(nav.get_by_role("link", name="Model", exact=True)).to_have_count(0)
    nav.get_by_role("link", name=MENU).click()
    expect(page.get_by_text("Set up credential storage", exact=True)).to_be_visible()
    expect(page.get_by_role("alert")).to_contain_text("PROVIDER_CREDENTIALS_ENCRYPTION_KEY")
    expect(page.get_by_role("link", name="AI connections setup guide")).to_be_visible()
    expect(page.get_by_role("button", name="Save connection")).to_have_count(0)
    expect(page.get_by_role("button", name="Save preset")).to_be_visible()
    assert not writes
    send({"state": "old-binding-only"})
    page.reload()
    expect(page.get_by_text("Set up credential storage", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Save connection")).to_have_count(0)
    for fault in (404, "network", 500):
        page.reload()
        expect(page.get_by_role("alert")).to_contain_text("release" if fault == 404 else "Could not read AI settings")
        expect(page.get_by_role("button", name="Save connection")).to_have_count(0)
    fault = None
    page.get_by_role("button", name="Retry").click()
    expect(page.get_by_text("Set up credential storage", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Save connection")).to_have_count(0)
    preset = page.get_by_role("form", name="New AI preset")
    preset.get_by_label("Preset name").fill("Draft without a vault")
    preset.get_by_role("button", name="Save preset").click()
    expect(page.get_by_text("Draft without a vault (draft)", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Set preset", exact=False)).to_have_count(0)
    send({"state": "key-present"})
    page.reload()
    form = page.get_by_role("form", name="Add AI connection")
    for name in ("Alpha", "Beta"):
        form.get_by_label("Connection name").fill(name)
        form.get_by_label("Provider", exact=False).select_option("opencode_console")
        form.get_by_role("combobox", name=re.compile("^Model")).select_option("deepseek-v4.1-flash")
        form.get_by_label("Protocol", exact=False).select_option("chat_completions")
        form.get_by_label("Models-only OpenCode").fill("synthetic-only-" + name)
        form.get_by_text("Enable this connection for use in presets", exact=True).click()
        expect(form.get_by_role("checkbox")).to_be_checked()
        form.get_by_role("button", name="Save connection").click()
        expect(page.get_by_text(re.compile("^" + name + " ·")).first).to_be_visible()
    preset.get_by_label("Preset name").fill("Offline fallback")
    for name in ("Alpha", "Beta"):
        select = preset.get_by_label("Saved connection")
        opt = select.locator("option").filter(has_text=name)
        select.select_option(opt.get_attribute("value"))
        preset.get_by_role("button", name="Add to order").click()
    preset.get_by_role("button", name="Save preset").click()
    saved = page.locator("section").filter(has=page.get_by_role("heading", name="Saved presets", exact=True))
    expect(saved.locator("li").nth(0)).to_contain_text("Alpha")
    send({"state": "key-missing"})
    page.reload()
    expect(page.get_by_text("Credential storage is unavailable", exact=True)).to_be_visible()
    expect(page.get_by_role("button", name="Disable connection")).to_have_count(2)
    expect(page.get_by_role("button", name="Edit connection")).to_have_count(0)
    saved.get_by_role("button", name="Edit preset order: Offline fallback").click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_role("button", name=re.compile("^Move Beta .* earlier$")).click()
    dialog.get_by_role("button", name="Save preset changes").click()
    expect(dialog).to_have_count(0)
    page.reload()
    expect(saved.locator("li").nth(0)).to_contain_text("Beta")
    expect(saved.locator("li").nth(1)).to_contain_text("Alpha")
    expect(page.locator("body")).not_to_contain_text("synthetic-only-")
    page.get_by_role("link", name="All settings", exact=True).click()
    nav.get_by_role("link", name=MENU).click()
    expect(saved.locator("li").nth(0)).to_contain_text("Beta")
    page.get_by_role("button", name="Work only", exact=True).click()
    expect(page.get_by_text("Beta ·", exact=False)).to_have_count(0)
    assert not foreign, foreign
    assert [m for m, _ in writes] == ["POST", "POST", "POST", "POST", "PATCH"], writes
    assert [p for _, p in writes[:4]] == ["/api/ai/presets"] + ["/api/ai/connections"] * 2 + ["/api/ai/presets"], writes
    assert re.fullmatch(r"/api/ai/presets/[a-f0-9-]{36}", writes[4][1]), writes
    ctx.close()


if __name__ == "__main__":
    with sync_playwright() as p, subprocess.Popen(
        ["node", "scripts/smoke/ai-settings-fixture.mjs"], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, text=True, bufsize=1,
    ) as backend:
        try:
            browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_BIN"))
            run(backend, browser)
            browser.close()
        finally:
            backend.stdin.close()
    print("Mobile Settings index, setup/errors, duplicate provider keys, persistent reordered preset and work-only privacy passed.")
