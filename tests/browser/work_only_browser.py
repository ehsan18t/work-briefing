"""Rendered Work-only regression: production Vite bundle, actual Worker.fetch, synthetic SQLite only."""
import argparse
import json
import re
import subprocess
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import expect, sync_playwright


# Observe each document from its creation, before the app mounts. Unlike a final screenshot
# this also catches stale portal contents, accessible labels and input values between actions.
MONITOR = """
(() => {
  if (location.hostname !== '127.0.0.1') return;
  const work = () => ['"work"', 'work'].includes(localStorage.getItem('wb-scope-mode'));
  let protectedHere = work(), reported = false;
  // A second tab cannot respond until the browser delivers its storage event.
  for (const event of ['storage', 'click', 'change', 'keydown', 'pageshow']) {
    window.addEventListener(event, () => { protectedHere = work(); });
  }
  function check() {
    if (reported || !protectedHere || !document.body || !work() || getComputedStyle(document.body).display === "none") return;
    const values = [document.body.textContent, document.title];
    for (const e of document.querySelectorAll('input, textarea, [aria-label], [title], [placeholder]')) {
      values.push(e.value, e.getAttribute('aria-label'), e.title, e.placeholder);
    }
    if (values.some(v => typeof v === 'string' && v.includes('OrchidFixture'))) {
      reported = true; window.reportMixedRender(location.pathname);
    }
  }
  new MutationObserver(check).observe(document, {childList:true, subtree:true, characterData:true, attributes:true});
  const frame = () => { check(); requestAnimationFrame(frame) }; requestAnimationFrame(frame);
})();
"""


class Fixture:
    def __init__(self):
        self.proc = subprocess.Popen(
            ["node", str(Path(__file__).with_name("work_only_fixture.ts"))],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
        )
        self.seed = json.loads(self.proc.stdout.readline())
        self.origin = self.seed["origin"]
        assert urlsplit(self.origin).hostname == "127.0.0.1"
        dist = Path(__file__).resolve().parents[2] / "dist"
        self.index = (dist / "index.html").read_bytes()
        self.assets = {f"/assets/{p.name}": p.read_bytes() for p in (dist / "assets").iterdir() if p.is_file()}
        self.calls, self.outside, self.held = [], [], None
        self.hold_next = None

    def api(self, path, method="GET", data=None, account=None):
        msg = dict(path=path, method=method, account=account)
        if data is not None:
            msg["data"] = data
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        reply = json.loads(self.proc.stdout.readline())
        assert "error" not in reply, reply
        return reply

    def route(self, route):
        req = route.request
        url = urlsplit(req.url)
        if f"{url.scheme}://{url.netloc}" != self.origin:
            self.outside.append(url.hostname)
            return route.abort()
        if url.path.startswith("/api/"):
            raw = url.path + ("?" + url.query if url.query else "")
            args = parse_qs(url.query)
            # Use two, not 500, real rows to exercise the real remote search/pagination path.
            # Only the initial work-scoped page is shortened; no result rows or scopes are fabricated.
            path = re.sub(r"\blimit=500\b", "limit=2", raw) if args.get("scope") == ["work"] else raw
            data = req.post_data_json if req.post_data is not None else None
            reply = self.api(path, req.method, data, req.headers.get("x-briefing-account"))
            self.calls.append((req.method, raw, data, reply["status"]))
            kwargs = dict(status=reply["status"], content_type="application/json", body=json.dumps(reply["body"]))
            if self.hold_next and self.hold_next(req.method, raw):
                self.hold_next, self.held = None, (route, kwargs)
                return
            return route.fulfill(**kwargs)
        if url.path in self.assets:
            mime = "text/css" if url.path.endswith(".css") else "text/javascript"
            return route.fulfill(content_type=mime, body=self.assets[url.path])
        if url.path in ("/", "/tasks", "/money", "/settings", "/runs/run-qa"):
            return route.fulfill(content_type="text/html", body=self.index)
        return route.fulfill(status=404, body="")

    def release(self):
        route, kwargs = self.held
        self.held = None
        route.fulfill(**kwargs)

    def close(self):
        self.proc.stdin.close()
        self.proc.wait(timeout=8)


def button(root, name):
    return root.get_by_role("button", name=name, exact=True)


def workflows(context, f, checks):
    page = context.new_page()
    switch = context.new_page()
    work, personal = f.seed["work"], f.seed["personal"]
    work_title, private_title = "Studio design review", "OrchidFixture errand"
    turn_on = lambda: switch.get_by_text("Work only", exact=True).click()
    turn_off = lambda: button(switch, "Exit work only").click()
    def go(p, path):
        p.goto(f.origin + path, wait_until="domcontentloaded")
    def nav(p, label, mobile=False):
        return p.get_by_role("navigation", name="Mobile navigation" if mobile else "Main navigation").get_by_role(
            "link", name=label, exact=True
        )
    def protected(p):
        expect(button(p, "Exit work only")).to_be_visible()
        expect(p.get_by_text(private_title, exact=True)).to_have_count(0)
    def checked(label):
        checks.append(label)
        print("PASS:", label, flush=True)

    # Open genuine mixed views first. Switch via the owner's other, already-open tab.
    go(switch, "/")
    expect(switch.get_by_text("OrchidFixture agenda", exact=True)).to_be_visible()
    go(page, f"/tasks?id={personal}")
    expect(page.get_by_role("heading", name=private_title)).to_be_visible()
    button(page, "Close task details").click()
    button(page, "Search or add (Ctrl+K)").click()
    dialog = page.get_by_role("dialog")
    dialog.get_by_role("textbox").fill("OrchidFixture")
    button(dialog, "Search memory & meetings").click()
    expect(page.get_by_text("OrchidFixture list body", exact=True)).to_be_visible()
    turn_on()
    protected(page)
    protected(switch)
    expect(page.get_by_role("dialog")).to_have_count(0)
    expect(nav(page, "Money")).to_have_count(0)
    expect(nav(page, "Settings")).to_have_count(0)
    expect(page.get_by_label("Filter by scope")).to_have_count(0)
    expect(page.get_by_text(work_title, exact=True)).to_be_visible()
    expect(switch.get_by_role("tab", name=re.compile("Waiting & FYI"))).to_have_count(0)
    checked("Prior mixed cache, open context, personal task, and calendar clear on cross-tab entry")

    # A normal list read arrives after switching. It must not replace the scoped result.
    turn_off()
    expect(button(page, "Work only")).to_be_visible()
    f.hold_next = lambda method, path: method == "GET" and "/api/tasks?" in path and "status=closed" in path and "scope=" not in path
    with page.expect_request(lambda r: "/api/tasks?" in r.url and "status=closed" in r.url):
        page.get_by_text("Closed", exact=True).click()
    turn_on()
    protected(page)
    expect(page.get_by_text("Approved studio work", exact=True)).to_be_visible()
    with page.expect_response(lambda r: "/api/tasks?" in r.url and "scope=" not in r.url and "status=closed" in r.url):
        f.release()
    protected(page)
    checked("A late normal read cannot restore personal closed results")

    # A normal-view POST completes after its dialog and notification viewport unmount.
    turn_off()
    expect(button(page, "Work only")).to_be_visible()
    button(page, "New task").click()
    form = page.get_by_role("dialog")
    form.get_by_text("Personal", exact=True).click()
    form.get_by_role("textbox", name=re.compile("^Title")).fill("OrchidFixture delayed save")
    f.hold_next = lambda method, path: method == "POST" and path == "/api/tasks"
    with page.expect_request(lambda r: r.url.endswith("/api/tasks") and r.method == "POST"):
        button(form, "Add task").click()
    turn_on()
    protected(page)
    with page.expect_response(lambda r: r.url.endswith("/api/tasks") and r.request.method == "POST"):
        f.release()
    expect(page.get_by_role("dialog")).to_have_count(0)
    checked("A late personal creation confirmation never appears in the work notification viewport")

    page.get_by_text("Open", exact=True).click()
    search = page.get_by_role("searchbox", name="Search tasks")
    search.fill("Archive paperboard design")
    expect(page.get_by_text("Archive paperboard design", exact=True)).to_be_visible()
    assert any("q=Archive" in path and "scope=work" in path for _, path, _, _ in f.calls)
    button(page, "Clear search").click()
    page.get_by_role("combobox", name="Filter by priority", exact=True).click()
    page.get_by_role("option", name="Low", exact=True).click()
    button(page, "Clear search and filters").click()
    expect(page.get_by_text(work_title, exact=True)).to_be_visible()
    protected(page)
    checked("Work-only older search, priority filtering and clearing use the real scoped task list")

    page.locator("main").focus()
    page.keyboard.press("Control+k")
    palette = page.get_by_role("dialog")
    palette.get_by_placeholder("Search work tasks or type to add...").fill("Studio")
    expect(button(palette, "Add work task")).to_be_visible()
    for action in ("Add personal task", "New personal list", "Search memory & meetings"):
        expect(button(palette, action)).to_have_count(0)
    palette.get_by_text(work_title, exact=True).click()
    inspector = page.get_by_role("complementary", name=f"Task details {work}")
    expect(inspector.get_by_text("Workshop outline", exact=True)).to_be_visible()
    expect(inspector.get_by_text("History", exact=True)).to_have_count(0)
    expect(inspector.get_by_text("Evidence", exact=True)).to_have_count(0)
    button(inspector, "Edit task").click()
    expect(inspector.get_by_text("Personal", exact=True)).to_have_count(0)
    inspector.get_by_label("Title", exact=True).fill("Studio review ready")
    with page.expect_response(lambda r: r.url.endswith(f"/api/tasks/{work}") and r.request.method == "PATCH" and r.ok):
        button(inspector, "Save changes").click()
    expect(inspector.get_by_role("heading", name="Studio review ready")).to_be_visible()
    button(page, "Close task details").click()
    button(page, "New task").click()
    form = page.get_by_role("dialog")
    expect(form.get_by_text("Personal", exact=True)).to_have_count(0)
    form.get_by_role("textbox", name=re.compile("^Title")).fill("Outline new studio work")
    with page.expect_response(lambda r: r.url.endswith("/api/tasks") and r.request.method == "POST" and r.ok):
        button(form, "Add task").click()
    assert next(data for m, url, data, _ in reversed(f.calls) if m == "POST" and url == "/api/tasks")["scope"] == "work"
    checked("Keyboard palette opens verified work details; work edit and create reach the real Worker")

    for path in ("/settings?tab=profile", "/runs/run-qa", "/money?tab=transactions"):
        n = len(f.calls)
        go(page, path)
        expect(page.get_by_role("heading", name="Hidden in work-only mode")).to_be_visible()
        assert not any(raw.startswith(("/api/settings", "/api/runs", "/api/money/")) for _, raw, _, _ in f.calls[n:])
    nav(page, "All tasks").click()
    expect(page.get_by_role("heading", name="All tasks")).to_be_visible()
    page.go_back(wait_until="commit")
    expect(page.get_by_role("heading", name="Hidden in work-only mode")).to_be_visible()
    page.go_forward(wait_until="commit")
    page.reload(wait_until="domcontentloaded")
    protected(page)
    expect(page.get_by_role("heading", name="All tasks")).to_be_visible()
    checked("Money, Settings and run links are blocked before mount; Back, Forward and reload preserve mode")

    before = len(f.calls)
    go(page, f"/tasks?id={personal}&q=OrchidFixture&ctx=OrchidFixture")
    expect(page.get_by_text("Only work tasks can be opened in work-only mode.")).to_be_visible()
    expect(page.get_by_role("searchbox")).to_have_value("")
    expect(page).not_to_have_url(re.compile("OrchidFixture"))
    go(page, "/?tab=personal")
    protected(page)
    expect(page.get_by_role("heading", name="Focus", exact=True)).to_be_visible()
    assert not any(path.startswith("/api/context") for _, path, _, _ in f.calls[before:])
    page.set_viewport_size({"width": 390, "height": 844})
    nav(page, "All tasks", mobile=True).click()
    go(page, f"/tasks?id={work}")
    modal = page.get_by_role("dialog")
    expect(modal.get_by_role("heading", name="Studio review ready")).to_be_visible()
    button(modal, "Close task details").click()
    expect(nav(page, "Money", mobile=True)).to_have_count(0)
    checked("Direct links, stale search terms, personal Today tab and mobile task drawers obey Work only")

    go(page, "/money")
    button(page, "Exit work only").click()
    expect(page.get_by_role("heading", name="Money", exact=True)).to_be_visible()
    go(page, "/?tab=personal")
    expect(page.get_by_text("OrchidFixture list", exact=True)).to_be_visible()
    checked("Explicit exit returns mixed content and ordinary Money navigation")

    # Two full documents in one tab: Back may restore the old mixed page from the
    # browser's back/forward cache, or load it afresh. Both must present work only.
    go(page, "/tasks")
    button(page, "Work only").click()
    page.go_back(wait_until="commit")
    protected(page)
    expect(page.get_by_role("heading", name="Today", exact=True)).to_be_visible()
    expect(page.get_by_text("OrchidFixture list", exact=True)).to_have_count(0)
    checked("Returning to a prior mixed document preserves the owner's presentation choice")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--chrome", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    f = Fixture()
    checks, violations, errors = [], [], []
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=str(args.chrome.resolve()), headless=True,
                                        ignore_default_args=["--disable-back-forward-cache"], args=[
                "--disable-background-networking", "--disable-component-update", "--no-default-browser-check",
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ])
            context = browser.new_context(viewport={"width": 1360, "height": 960}, service_workers="block", locale="en-US")
            context.expose_binding("reportMixedRender", lambda _source, path: violations.append(path))
            context.add_init_script(MONITOR)
            context.route("**/*", f.route)
            context.on("page", lambda p: p.on("pageerror", lambda err: errors.append(str(err))))
            context.set_default_timeout(10000)
            workflows(context, f, checks)
            assert not violations and not f.outside and not errors, (violations, f.outside, errors)
            result = dict(head=subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip(),
                          browser=browser.version, checks=checks, unexpected_origins=f.outside,
                          mixed_render_observations=violations, page_errors=errors)
            args.out.mkdir(parents=True, exist_ok=True)
            (args.out / "evidence.json").write_text(json.dumps(result, indent=2) + "\n")
            context.close()
            browser.close()
    finally:
        f.close()


if __name__ == "__main__":
    main()
