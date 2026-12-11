# Money dialog regression

This test opens the **production Vite build** in a real Chrome, against the normal Worker routes with a disposable SQLite workspace. It clicks the two Bill Pay launchers and the Money header’s Log button, records the actual requests and receipts, and checks the ledger and bill rows. Wire faults are injected before dispatch or after Worker completion, never in production code. The fixture listens only on an ephemeral loopback port and denies outbound Worker fetches; the browser blocks all other origins.

With Node 24, the project’s npm dependencies, Python with `playwright==1.62.0`, and an installed Google Chrome:

```sh
npm run gen
./node_modules/.bin/vite build --config web/vite.config.ts
python tests/browser/money_retry_browser.py --fixture tests/browser/money_server.ts \
  --chrome "$(command -v google-chrome)" --out "$(mktemp -d)"
```

The driver starts and stops the fixture. No service account, working database, server URL, browser profile, development tunnel, or deployment is used. The PR-only CI job retains synthetic screenshots and a JSON result for three days; on pass the JSON identifies the exact Git revision, browser version, and tested outcomes.
