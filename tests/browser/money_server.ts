// Test-only: the compiled website and production Worker.fetch against in-memory SQLite.
// Fault controls use the parent process's stdin, never an application endpoint.
import { readFile, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { mock } from "node:test";
import { moneyWorker, workspace } from "../../worker/test/money_fixture.ts";

const { db, sql } = workspace();
const { request, session, api, rpc } = await moneyWorker({ mock }, db, sql); // No external fetch allowed.
const date = "2026-12-22";
const { account } = await api("POST", "accounts", { name: "Local checking", type: "bank", opening_balance: 500 });
await api("POST", "accounts", { name: "Local pocket", type: "cash" });
const { bill } = await api("POST", "bills", {
  name: "Studio utilities",
  expected_amount: 21,
  account_id: account.id,
  cycle: "monthly",
  due_day: 22,
  next_due_date: date,
});
const dist = new URL("../../dist/", import.meta.url);
const index = await readFile(new URL("index.html", dist));
const assets = new Map<string, Buffer>();
for (const name of await readdir(new URL("assets/", dist))) {
  assets.set(`/assets/${name}`, await readFile(new URL(`assets/${name}`, dist)));
}

type Mode = "pass" | "hold" | "holdLose" | "empty" | "lose" | "loseBefore" | "refuse";
type Observation = {
  seq: number;
  path: string;
  method: string;
  wire: Mode;
  raw?: string;
  body?: object;
  status?: number;
  reply?: object;
};
const ops: Observation[] = [];
let next: Mode = "pass";
let release: (() => void) | undefined;
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  try {
    if (url.pathname.startsWith("/api/")) {
      const target =
        req.method === "POST" &&
        (url.pathname === "/api/money/transactions" || url.pathname === `/api/money/bills/${bill.id}/pay` ||
          url.pathname === `/api/money/accounts/${account.id}/reconcile`);
      const wire = target ? next : "pass";
      if (target) next = "pass";
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const observation: Observation = {
        seq: ops.length + 1,
        path: url.pathname,
        method: req.method ?? "GET",
        wire,
        ...(target ? { raw, body: JSON.parse(raw) } : {}),
      };
      ops.push(observation);
      const loseReply = () => {
        // Deliver a partial response before breaking the connection so Chrome cannot transparently resend the POST.
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": "100" });
        res.write("{", () => res.destroy());
      };
      if (wire === "loseBefore") return loseReply();
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const result =
        wire === "refuse"
          ? Response.json({ error: "rate_limited", message: "Please retry later." }, { status: 429 })
          : await request(new Request(url, { method: req.method, headers, ...(raw ? { body: raw } : {}) }));
      const text = await result.text();
      observation.status = result.status;
      if (target) observation.reply = JSON.parse(text);
      // Worker.fetch finished, including SQLite COMMIT, before any loss or hold here.
      if (wire === "empty") return res.writeHead(200, { "Content-Type": "application/json" }).end();
      if (wire === "lose") return loseReply();
      if (wire === "hold" || wire === "holdLose")
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      if (wire === "holdLose") return loseReply();
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(text);
    } else if (url.pathname === "/money" || url.pathname === "/" || url.pathname === "/tasks") {
      res.writeHead(200, {
        "Content-Type": "text/html",
        "Set-Cookie": `wb_session=${session}; HttpOnly; SameSite=Strict; Path=/`,
      });
      res.end(index);
    } else if (assets.has(url.pathname)) {
      res.writeHead(200, { "Content-Type": url.pathname.endsWith(".css") ? "text/css" : "text/javascript" });
      res.end(assets.get(url.pathname));
    } else {
      res.writeHead(404).end();
    }
  } catch (error) {
    console.error(error);
    res.writeHead(500).end();
  }
});
const emit = (value: unknown) => console.log(JSON.stringify(value));
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  if (addr && typeof addr !== "string") {
    emit({ ready: true, origin: `http://127.0.0.1:${addr.port}`, bill: bill.id, account: account.id, date });
  }
});

for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  try {
    let result: unknown = true;
    switch (cmd.action) {
      case "mode":
        next = cmd.mode;
        break;
      case "release":
        release?.();
        release = undefined;
        break;
      case "externalPay":
        result = await rpc("pay_bill", {
          id: bill.id,
          expected_due_date: cmd.date,
          op_id: crypto.randomUUID(),
        });
        break;
      case "receiveIncome":
        result = await rpc("log_transaction", {kind: "income", account: account.id, amount_minor: 75, merchant: "Local refund share"});
        break;
      case "state":
        result = {
          tx: sql
            .prepare(
              "SELECT id,bill_id,kind,amount_minor,fee_minor,account_id,to_account_id,category,merchant,note,tags_json,occurred_on,budget_month,op_id FROM money_transactions ORDER BY rowid",
            )
            .all(),
          bill: sql.prepare("SELECT id,next_due_date,revision FROM money_bills").all(),
          receipts: sql.prepare("SELECT tx_id, operation FROM money_domain_receipts ORDER BY rowid").all(),
          ops,
        };
        break;
      case "exit":
        emit({ id: cmd.id, result: true });
        process.exit(0);
        break;
      default:
        throw new Error("Unknown fixture action");
    }
    emit({ id: cmd.id, result });
  } catch (error) {
    emit({ id: cmd.id, error: String(error) });
  }
}
server.close();
