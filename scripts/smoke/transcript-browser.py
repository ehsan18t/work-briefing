"""Mobile browser peer for the two-database hosted fixture. All browser URLs are intercepted."""
import json
import mimetypes
import os
import re
import sys
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

dist = Path("dist").resolve()
seed = json.loads(sys.stdin.readline())
origin = seed["origin"]
foreign = []
writes = []


def peer(message):
    print(json.dumps(message), flush=True)
    return json.loads(sys.stdin.readline())


def intercept(route):
    request = route.request
    u = urlparse(request.url)
    if f"{u.scheme}://{u.netloc}" != origin:
        foreign.append(u.netloc)
        return route.abort()
    if u.path.startswith("/api/"):
        if request.method != "GET":
            writes.append((request.method, u.path))
        result = peer(dict(url=request.url, method=request.method, headers=request.all_headers(), body=request.post_data))
        return route.fulfill(content_type="application/json", **result)
    file = (dist / u.path.lstrip("/")).resolve()
    assert file.is_relative_to(dist)
    if not file.is_file():
        file = dist / "index.html"
    return route.fulfill(path=file, content_type=mimetypes.guess_type(str(file))[0] or "application/octet-stream")


with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.getenv("CHROMIUM_BIN"))
    ctx = browser.new_context(viewport={"width": 390, "height": 844}, is_mobile=True, service_workers="block")
    ctx.route("**/*", intercept)
    ctx.add_cookies([{"name": "wb_session", "value": seed["session"], "url": origin, "httpOnly": True}])
    page = ctx.new_page()
    page.goto(origin + "/settings")
    page.get_by_role("navigation", name="Settings sections").get_by_role("link", name="AI connections and presets").click()
    saved = page.locator("section").filter(has=page.get_by_role("heading", name="Saved presets", exact=True))
    expect(saved.locator("li").first).to_contain_text("route 1")
    saved.get_by_role("button", name="Edit preset order").click()
    dlg = page.get_by_role("dialog")
    dlg.get_by_role("button", name=re.compile(r"^Move route 0 .* earlier$")).click()
    dlg.get_by_role("button", name="Save preset changes").click()
    expect(dlg).to_have_count(0)
    page.reload()
    expect(saved.locator("li").first).to_contain_text("route 0")
    page.get_by_role("link", name="Go to Today to run one transcript").click()
    expect(page.get_by_role("button", name="Sync only", exact=True)).to_be_visible()
    page.get_by_role("button", name="Run transcript with AI").click()
    dlg = page.get_by_role("dialog", name="Run one transcript with AI")
    select = dlg.get_by_label("Transcript", exact=True)
    select.select_option(label="Design sync")
    choice = dlg.get_by_label("One-run preset")
    # Even with a saved binding, no call starts without a choice and explicit consent.
    expect(dlg.get_by_role("button", name="Preview destinations")).to_be_disabled()
    choice.select_option(label="Use saved binding: Fixture order")
    dlg.get_by_role("button", name="Preview destinations").click()
    preview = dlg.get_by_role("list", name="Destinations in fallback order").get_by_role("listitem")
    expect(preview.nth(0)).to_contain_text("route 0")
    expect(preview.nth(1)).to_contain_text("route 1")
    dlg.get_by_role("button", name="Confirm destinations and data").click()
    dlg.get_by_role("button", name="Start transcript run").click()
    expect(dlg.get_by_text("Run ID:", exact=False)).to_be_visible()
    assert peer({"job": True})["result"] == "complete"
    dlg.get_by_role("button", name="Check status").click()
    expect(dlg.get_by_text("Transcript run: complete.", exact=False)).to_be_visible()
    dlg.get_by_role("button",name="View transcript result",exact=True).click()
    result = dlg.get_by_role("region",name="Transcript result")
    expect(result.get_by_text("Fixture meeting",exact=True)).to_be_visible()
    expect(result.get_by_text("Use the amber option",exact=True)).to_be_visible()
    expect(result.get_by_text("Noa: I'll bring samples.",exact=True)).to_be_visible()
    expect(result.get_by_text("Bring samples",exact=True)).to_be_visible()
    # Owner can recover the result after a full reload, without retaining extracted text in browser storage.
    page.reload()
    page.get_by_role("button", name="Transcript run status",exact=True).click()
    dlg.get_by_role("button",name="View transcript result",exact=True).click()
    expect(result.get_by_text("Noa: I'll bring samples.",exact=True)).to_be_visible()
    assert peer({"changed":True})["changed"]
    dlg.get_by_role("button",name="View transcript result",exact=True).click()
    expect(result).to_have_count(0)
    expect(dlg.get_by_text("No verified transcript result is available here.",exact=False)).to_be_visible()
    assert not foreign, foreign
    assert [x[0] for x in writes] == ["PATCH", "POST", "POST", "POST"], writes
    assert [x[1] for x in writes[1:]] == ["/api/ai/preview", "/api/ai/consents", "/api/runs/with-ai"], writes
    browser.close()
