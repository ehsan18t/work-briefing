"""Real Money dialogs, served from the production Vite build by an isolated Worker/SQLite fixture."""
import argparse
import json
import re
import subprocess
import time
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright


class Fixture:
    def __init__(self, path):
        self.process = subprocess.Popen(
            ["node", str(path.resolve())], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True
        )
        self.ready = json.loads(self.process.stdout.readline())
        self.origin = self.ready["origin"]
        assert urlsplit(self.origin).hostname == "127.0.0.1"
        self.seq = 0

    def ask(self, action, **payload):
        self.seq += 1
        cmd = {"id": self.seq, "action": action, **payload}
        self.process.stdin.write(json.dumps(cmd) + "\n")
        self.process.stdin.flush()
        data = json.loads(self.process.stdout.readline())
        assert data.get("id") == self.seq and "error" not in data, data
        return data.get("result")

    def state(self):
        return self.ask("state")

    def mode(self, value):
        self.ask("mode", mode=value)

    def close(self):
        try:
            if self.process.poll() is None:
                self.process.stdin.write('{"id":0,"action":"exit"}\n')
                self.process.stdin.flush()
                self.process.stdin.close()
                self.process.wait(5)
        finally:
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait()


def target_calls(state, kind):
    return [op for op in state["ops"] if op["method"] == "POST" and
            (op["path"].endswith("/pay") if kind == "bill" else op["path"] == "/api/money/transactions")]


def audit_rows(state, kind):
    return [tx for tx in state["tx"] if bool(tx.get("bill_id")) == (kind == "bill")]


class MoneyUI:
    def __init__(self, page, fixture, out):
        self.page, self.f, self.out = page, fixture, out
        self.results = []
        self.pngs = []

    def shot(self, name):
        self.page.screenshot(path=self.out / (name + ".png"), animations="disabled")
        self.pngs.append(name + ".png")

    def record(self, name, **observed):
        print("PASS", name, flush=True)
        self.results.append({"case": name, **observed})

    def tab(self, name):
        self.page.get_by_role("tab", name=re.compile("^" + re.escape(name))).click()

    def btn(self, container, name):
        return container.get_by_role("button", name=name, exact=True)

    def launch(self, kind):
        if kind == "pay":
            b = self.btn(self.page, "Pay")
        elif kind == "mark":
            b = self.btn(self.page, "Mark paid")
        else:
            b = self.btn(self.page, "Log")
        b.focus()
        b.press("Enter")
        d = self.page.get_by_role("dialog", name="Pay Studio utilities" if kind in ("pay", "mark") else "Log transaction")
        expect(d).to_be_visible()
        # Real native keyboard traversal goes into the modal, not a background action.
        self.page.keyboard.press("Tab")
        self.page.wait_for_function("() => document.activeElement?.closest('[role=dialog]') !== null")
        return d

    def closed(self):
        expect(self.page.get_by_role("dialog")).to_have_count(0)

    def amt(self, d, bill=False):
        return d.get_by_label(re.compile(r"^Amount paid \(" if bill else r"^Amount \("))

    def quick(self, merchant="Corner shop", amt="12.35", note="Sample groceries"):
        d = self.launch("log")
        self.amt(d).fill(amt)
        d.get_by_label("Merchant / Where").fill(merchant)
        d.get_by_label("Note (optional)").fill(note)
        return d

    def tap(self, d, name):
        self.btn(d, name).click()

    def no_stored_terms(self):
        saved = self.page.evaluate("() => JSON.stringify([Object.entries(localStorage),Object.entries(sessionStorage)])")
        for term in ("Corner shop", "Sample groceries", "Studio utilities"):
            assert term not in saved

    def bill_flow(self):
        f, p = self.f, self.page
        date0 = f.ready["date"]
        d = self.launch("pay")
        expect(d.get_by_text("Due " + date0, exact=True)).to_be_visible()
        expect(self.amt(d, True)).to_have_value("21")
        self.shot("bill-before-stale-submit")
        # Another legitimate client pays that exact occurrence while this dialog stays open.
        other = f.ask("externalPay", date=date0)
        assert other["transaction_id"]
        self.tap(d, "Confirm paid")
        self.closed()
        expect(p.get_by_text("Bill already handled", exact=True)).to_be_visible()
        self.shot("bill-after-stale-receipt")
        st = f.state()
        op = target_calls(st, "bill")[-1]
        assert op["body"]["expected_due_date"] == date0 and op["body"]["op_id"]
        assert op["reply"]["already_handled"] and op["reply"]["transaction_id"] is None
        rows = audit_rows(st, "bill")
        assert len(rows) == 1 and rows[0]["id"] == other["transaction_id"]
        assert any(r["tx_id"]==other["transaction_id"] and r["operation"]=="bill_payment" for r in st["receipts"])
        date1 = st["bill"][0]["next_due_date"]
        assert date1 != date0
        self.record("Stale Overview bill honored its displayed occurrence", requested=date0, after=date1,
                    receipt=rows[0]["id"], ledger_rows=len(rows))
        self.tab("Bills & Planned")
        d = self.launch("mark")
        expect(d.get_by_text("Due " + date1, exact=True)).to_be_visible()
        self.amt(d, True).fill("24.75")
        f.mode("lose")
        self.tap(d, "Confirm paid")
        expect(self.btn(d, "Retry payment")).to_be_visible()
        expect(self.amt(d, True)).to_be_disabled()
        expect(d.get_by_label("Pay from account (optional)")).to_be_disabled()
        self.shot("bill-uncertain")
        st = f.state()
        first = target_calls(st, "bill")[-1]
        assert first["body"]["op_id"] != op["body"]["op_id"] and first["body"]["expected_due_date"] == date1
        assert first["body"]["amount"] == 24.75 and first["reply"]["transaction_id"]
        assert len(audit_rows(st,"bill")) == 2
        # A rate-limit on a retry cannot say the first request failed.
        f.mode("refuse")
        with p.expect_response(lambda r: r.request.method == "POST" and r.url.endswith("/pay") and r.status == 429):
            self.tap(d, "Retry payment")
        expect(self.btn(d, "Close and check bill")).to_be_enabled()
        expect(self.amt(d, True)).to_be_disabled()
        self.tap(d, "Retry payment")
        self.closed()
        st = f.state()
        retry = target_calls(st, "bill")[-3:]
        assert len({x["raw"] for x in retry}) == 1
        assert retry[-1]["reply"]["transaction_id"] == first["reply"]["transaction_id"]
        rows = audit_rows(st, "bill")
        assert len(rows) == 2 and sum(r["amount_minor"] for r in rows) == 4575
        assert st["bill"][0]["next_due_date"] != date1
        self.shot("bill-confirmed-retry")
        self.record("Bill retry retained key, amount, account and date after loss then a refusal",
                    op_id=retry[0]["body"]["op_id"], wire=[x["wire"] for x in retry],
                    original_receipt=first["reply"]["transaction_id"], replay_receipt=retry[-1]["reply"]["transaction_id"],
                    ledger_rows=len(rows), next_due=st["bill"][0]["next_due_date"])
        # Hidden amount stays out of the dialog, but the underlying default remains payable.
        self.btn(p, "Toggle privacy blur").click()
        d = self.launch("mark")
        expect(self.amt(d, True)).to_have_value("")
        assert "24.75" not in d.inner_text()
        f.mode("lose")
        self.tap(d, "Confirm paid")
        expect(self.btn(d, "Close and check bill")).to_be_enabled()
        count = sum(x["path"].startswith("/api/money/summary") for x in f.state()["ops"])
        with p.expect_response(lambda r: "/api/money/summary" in r.url and r.ok):
            self.tap(d, "Close and check bill")
        self.closed()
        st = f.state()
        assert sum(x["path"].startswith("/api/money/summary") for x in st["ops"]) > count
        assert len(audit_rows(st,"bill")) == 3
        expect(p.get_by_text(re.compile(r"Hard deadline: " + st["bill"][0]["next_due_date"])).first).to_be_visible()
        self.record("Privacy bill and close-and-check displayed the refreshed next occurrence", ledger_rows=3,
                    next_due=st["bill"][0]["next_due_date"])
        self.btn(p, "Toggle privacy blur").click()

    def log_flow(self):
        p, f = self.page, self.f
        self.tab("Transactions")
        d = self.quick()
        self.shot("quick-before-first-submit")
        f.mode("lose")
        self.tap(d,"Save")
        expect(self.btn(d,"Retry transaction")).to_be_visible()
        for field in [self.amt(d),d.get_by_label("Merchant / Where"),d.get_by_label("Note (optional)"),
                      d.get_by_label("Tags (optional)"),d.get_by_label("Account (leave empty for Unassigned)")]:
            expect(field).to_be_disabled()
        self.shot("quick-uncertain")
        f.mode("refuse")
        with p.expect_response(lambda r: r.url.endswith("/transactions") and r.request.method=="POST" and r.status==429):
            self.tap(d,"Retry transaction")
        expect(self.btn(d,"Close and check ledger")).to_be_enabled()
        expect(self.amt(d)).to_be_disabled()
        self.no_stored_terms()
        self.tap(d,"Retry transaction")
        self.closed()
        st=f.state()
        ops=target_calls(st,"log")[-3:]
        assert len(ops)==3 and len({op["raw"] for op in ops})==1
        tx=ops[0]["reply"]["transaction"]
        assert ops[-1]["reply"]["transaction"]["id"]==tx["id"] and tx["amount_minor"]==1235
        assert len(audit_rows(st,"log"))==1
        expect(p.get_by_text("Corner shop", exact=True).first).to_be_visible()
        self.shot("quick-after-confirmed-retry")
        self.record("Plain Quick Log recorded once after committed loss, later 4xx and successful replay",
                    op_id=ops[0]["body"]["op_id"], wire=[op["wire"] for op in ops],
                    original_receipt=tx["id"], replay_receipt=ops[-1]["reply"]["transaction"]["id"], ledger_rows=1)
        d=self.quick()  # Intentionally identical, independent purchase.
        self.tap(d,"Save")
        self.closed()
        st=f.state()
        new=target_calls(st,"log")[-1]
        assert new["body"]["op_id"]!=ops[0]["body"]["op_id"] and new["reply"]["transaction"]["id"]!=tx["id"]
        assert len(audit_rows(st,"log"))==2
        self.record("New intentionally identical Quick Log received a new key and receipt",
                    op_id=new["body"]["op_id"], receipt=new["reply"]["transaction"]["id"])
        self.tab("Overview")
        d=self.quick("Bookshop", "11.25", "Book")
        f.mode("lose")
        self.tap(d,"Save")
        expect(self.btn(d,"Close and check ledger")).to_be_enabled()
        with p.expect_response(lambda r: "/api/money/transactions?" in r.url and r.ok):
            self.tap(d,"Close and check ledger")
        self.closed()
        expect(p.get_by_role("tab", name=re.compile("^Transactions"))).to_have_attribute("aria-selected", "true")
        expect(p.get_by_text("Bookshop", exact=True).first).to_be_visible()
        assert len(audit_rows(f.state(),"log"))==3
        self.record("Closing an uncertain Quick Log reloaded the ledger",merchant="Bookshop",ledger_rows=3)
        d=self.quick("Another cart","5","")
        f.mode("loseBefore")
        self.tap(d,"Save")
        expect(self.btn(d,"Retry transaction")).to_be_enabled()
        assert len(audit_rows(f.state(),"log"))==3
        self.tap(d,"Retry transaction")
        self.closed()
        st=f.state();ops=target_calls(st,"log")[-2:]
        assert ops[0]["raw"]==ops[1]["raw"] and len(audit_rows(st,"log"))==4
        self.record("Retry also works when the original message never reached the Worker", receipt=ops[-1]["reply"]["transaction"]["id"])

    def other_kinds(self):
        p,f=self.page,self.f
        self.tab("People (IOUs)")
        d=self.launch("log")
        d.get_by_text("Transfer / Withdraw",exact=True).click()
        self.amt(d).fill("3.50")
        d.get_by_label(re.compile(r"^Fee \(")).fill("0.23")
        # A real 422: a normal transfer is missing its source.
        with p.expect_response(lambda r: r.url.endswith("/transactions") and r.request.method=="POST" and r.status==422):
            self.tap(d,"Save")
        expect(p.get_by_text("Transaction not confirmed",exact=True).first).to_be_visible()
        expect(self.amt(d)).to_be_enabled()
        assert [op for op in target_calls(f.state(),"log") if op.get("status")==422]
        d.get_by_label("From account").click()
        p.get_by_role("option",name=re.compile("^Local checking")).click()
        d.get_by_label(re.compile("^To account")).click()
        p.get_by_role("option",name=re.compile("^Local pocket")).click()
        self.tap(d,"Save");self.closed()
        st=f.state();op=target_calls(st,"log")[-1];tx=op["reply"]["transaction"]
        assert tx["kind"]=="transfer" and tx["amount_minor"]==350 and tx["fee_minor"]==23
        assert tx["to_account_id"]!=tx["account_id"] and tx["account_id"]==f.ready["account"]
        self.record("A first definite validation failure remained editable; a normal transfer and fee posted",
                    receipt=tx["id"], amount_minor=tx["amount_minor"], fee_minor=tx["fee_minor"])
        self.tab("Accounts & Goals")
        for kind,choice,tag in (("income","Income","Local payer"),("refund","Refund","Local refund")):
            d=self.launch("log");d.get_by_text(choice,exact=True).click();self.amt(d).fill("6.25")
            d.get_by_label("Payer / Source name" if kind=="income" else "Merchant / Where").fill(tag)
            d.get_by_label("Date (optional)").fill("2026-12-09")
            if kind=="income":d.get_by_label("Budget month (optional)").fill("2026-12")
            tags=d.get_by_label("Tags (optional)");tags.fill("sample");tags.press("Enter")
            self.tap(d,"Save");self.closed()
            op=target_calls(f.state(),"log")[-1];tx=op["reply"]["transaction"]
            assert tx["kind"]==kind and tx["amount_minor"]==625 and tx["merchant"]==tag and op["body"]["tags"]==["sample"]
            assert tx["occurred_on"]=="2026-12-09"
            if kind=="income": assert op["body"]["budget_month"]=="2026-12"
            self.record("Quick Log retained normal "+kind+" terms",receipt=tx["id"],date=tx["occurred_on"],tags=op["body"]["tags"])
        self.no_stored_terms()


    def reconcile_flow(self):
        p, f = self.page, self.f
        self.tab("Accounts & Goals")
        account_button = self.btn(p, "Reconcile Local checking")
        def dialog():
            account_button.click()
            d = p.get_by_role("dialog", name="Reconcile Local checking")
            expect(d).to_be_visible()
            return d
        def reconcile_calls():
            return [op for op in f.state()["ops"] if op["path"].endswith("/reconcile") and op["method"] == "POST"]

        # Test both a real adjustment and a new, independent count which needs no adjustment.
        previous_key = None
        for no_change, target in ((False, 34025), (True, 34100)):
            d = dialog()
            field = d.get_by_label(re.compile(r"^Actual balance right now"))
            field.fill(str(target / 100))
            before = sum(r["kind"] == "adjustment" for r in f.state()["tx"])
            f.mode("lose")
            self.tap(d, "Snap balance")
            expect(self.btn(d, "Retry reconciliation")).to_be_enabled()
            expect(field).to_be_disabled()
            first = reconcile_calls()[-1]
            assert first["reply"]["account"]["balance_minor"] == target
            original_id = (first["reply"]["adjustment"] or {}).get("id")
            assert (original_id is None) == no_change
            assert (first["reply"]["delta_minor"] == 0) == no_change
            assert first["body"]["op_id"] and first["body"]["op_id"] != previous_key
            previous_key = first["body"]["op_id"]
            f.ask("receiveIncome")  # A separate client records 0.75 after the lost confirmation.
            f.mode("refuse")
            with p.expect_response(lambda r: r.url.endswith("/reconcile") and r.status == 429):
                self.tap(d, "Retry reconciliation")
            expect(field).to_be_disabled()
            expect(self.btn(d, "Close and check ledger")).to_be_enabled()
            if not no_change:
                self.shot("reconcile-uncertain")
            self.tap(d, "Retry reconciliation")
            self.closed()
            calls = reconcile_calls()[-3:]
            assert [op["wire"] for op in calls] == ["lose", "refuse", "pass"]
            assert len({op["raw"] for op in calls}) == 1
            replay = calls[-1]["reply"]
            assert replay["account"]["balance_minor"] == target + 75
            assert (replay["adjustment"] or {}).get("id") == original_id
            assert replay["delta_minor"] == first["reply"]["delta_minor"]
            assert sum(r["kind"] == "adjustment" for r in f.state()["tx"]) == before + int(not no_change)
            if no_change:
                self.shot("reconcile-confirmed")
            self.record("A lost " + ("zero-delta count" if no_change else "adjustment") +
                        " kept its receipt without reversing later income",
                        receipt=original_id, target_minor=target, current_minor=target + 75,
                        original_delta_minor=replay["delta_minor"], wire=[op["wire"] for op in calls])

        d = dialog()
        d.get_by_label(re.compile(r"^Actual balance right now")).fill("351.25")
        f.mode("empty")
        self.tap(d, "Snap balance")
        expect(self.btn(d, "Close and check ledger")).to_be_enabled()
        with p.expect_response(lambda r: "/api/money/transactions?" in r.url and r.ok):
            self.tap(d, "Close and check ledger")
        self.closed()
        expect(p.get_by_role("tab", name=re.compile("^Transactions"))).to_have_attribute("aria-selected", "true")
        self.record("An uncertain reconciliation could be closed to check the refreshed ledger")

    def empty_receipts(self):
        # A transport can return HTTP 200 with no response body even after a successful commit.
        self.tab("Overview")
        for kind in ("log", "bill"):
            before = len(audit_rows(self.f.state(), kind))
            dialog = self.quick("Cafe receipt", "7.75", "Local sample") if kind=="log" else self.launch("pay")
            self.f.mode("empty")
            self.tap(dialog, "Save" if kind=="log" else "Confirm paid")
            retry = "Retry transaction" if kind=="log" else "Retry payment"
            expect(self.btn(dialog,retry)).to_be_enabled()
            expect(self.amt(dialog,kind=="bill")).to_be_disabled()
            assert len(audit_rows(self.f.state(), kind)) == before+1
            self.tap(dialog,retry)
            self.closed()
            st = self.f.state()
            calls = target_calls(st,kind)[-2:]
            assert calls[0]["wire"]=="empty" and calls[0]["raw"]==calls[1]["raw"]
            def id_of(op):
                return op["reply"]["transaction"]["id"] if kind=="log" else op["reply"]["transaction_id"]
            assert id_of(calls[0]) == id_of(calls[1]) and len(audit_rows(st,kind)) == before+1
            self.record("A blank successful HTTP reply retained the "+kind+" intent and replayed just once",
                        receipt=id_of(calls[1]), ledger_rows=before+1)

    def late(self, mode, fresh_kind, old_kind="log"):
        p,f=self.page,self.f
        # Use browser history like a person navigating away while a posted receipt is delayed.
        p.goto(f.origin+"/tasks",wait_until="domcontentloaded")
        nav=p.get_by_role("navigation",name="Main navigation")
        nav.get_by_role("link",name="Money",exact=True).click()
        d=self.quick("Held "+mode,"8.75","Pending reply") if old_kind=="log" else self.launch("pay")
        before=len(target_calls(f.state(),old_kind))
        f.mode(mode)
        self.tap(d,"Save" if old_kind=="log" else "Confirm paid");expect(self.amt(d,old_kind=="bill")).to_be_disabled()
        p.keyboard.press("Escape")
        expect(d).to_be_visible()
        # An ordinary rapid repeated submit can't create an additional request while pending.
        p.keyboard.press("Enter")
        limit=time.monotonic()+8
        while True:
            ops=target_calls(f.state(),old_kind)
            if len(ops)>before and ops[-1].get("reply"):break
            if time.monotonic()>limit:raise AssertionError("fixture did not receive held POST")
            p.wait_for_timeout(40)
        assert len(ops)==before+1
        p.go_back(wait_until="commit");p.wait_for_url("**/tasks")
        p.go_forward(wait_until="commit");p.wait_for_url(re.compile(r"/money(?:[?#].*)?$"))
        if fresh_kind=="log":
            new=self.quick("New unsent draft","17.45","Still editing")
            new_field=self.amt(new);expected="17.45"
        else:
            new=self.launch("pay");new_field=self.amt(new,True);new_field.fill("19.25");expected="19.25"
        # Both late outcomes invalidate the same real query. Wait for that handler's read.
        with p.expect_response(lambda r: "/api/money/summary" in r.url and r.ok):
            f.ask("release")
        expect(new).to_be_visible();expect(new_field).to_be_enabled();expect(new_field).to_have_value(expected)
        if fresh_kind=="log":expect(new.get_by_label("Merchant / Where")).to_have_value("New unsent draft")
        self.shot("old-"+old_kind+"-"+mode.lower()+"-left-new-"+fresh_kind+"-open")
        self.tap(new,"Cancel");self.closed()
        assert len(target_calls(f.state(),old_kind))==before+1
        self.record("A late "+mode+" "+old_kind+" outcome left a newer "+fresh_kind+" draft untouched",displayed_amount=expected)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--fixture",type=Path,required=True)
    parser.add_argument("--out",type=Path,required=True)
    parser.add_argument("--chrome",type=Path,required=True)
    args=parser.parse_args();args.out.mkdir(parents=True,exist_ok=True)
    f=Fixture(args.fixture)
    try:
        with sync_playwright() as pw:
            browser=pw.chromium.launch(executable_path=str(args.chrome.resolve()),headless=True,
                args=["--disable-background-networking","--disable-component-update","--no-default-browser-check",
                      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
            context=browser.new_context(viewport={"width":1360,"height":1060},service_workers="block",locale="en-US")
            outside=[]
            def isolated(route):
                if route.request.url.startswith(f.origin+"/"):
                    route.continue_()
                else:
                    outside.append(urlsplit(route.request.url).hostname);route.abort()
            context.route("**/*",isolated)
            page=context.new_page();page.set_default_timeout(10000)
            errors=[];page.on("pageerror",lambda err:errors.append(str(err)))
            ui=MoneyUI(page,f,args.out)
            try:
                page.goto(f.origin+"/money",wait_until="domcontentloaded")
                ui.bill_flow();ui.log_flow();ui.other_kinds();ui.empty_receipts();ui.late("hold","log");ui.late("holdLose","pay","bill")
                ui.reconcile_flow();ui.no_stored_terms()
                assert not outside and not errors,(outside,errors)
                result={"status":"passed","head":subprocess.check_output(["git","rev-parse","HEAD"],text=True).strip(),
                    "browser":browser.version,"cases":ui.results,"screenshots":ui.pngs,
                    "external_browser_hosts":outside,"uncaught_page_errors":errors}
                (args.out/"evidence.json").write_text(json.dumps(result,indent=2)+"\n")
                print("Rendered business workflows passed",result["head"],result["browser"],flush=True)
            except Exception:
                ui.shot("failure-last-visible-state")
                (args.out/"failure.json").write_text(json.dumps({"completed":ui.results,"page_errors":errors,
                    "last_observed_dialog":page.get_by_role("dialog").all_text_contents()},indent=2)+"\n")
                raise
            finally:
                context.close();browser.close()
    finally:
        f.close()


if __name__=="__main__":
    main()
