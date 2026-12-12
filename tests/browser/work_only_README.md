# Work-only presentation regression

The Playwright test opens the production Vite bundle in a new Chrome profile. All requests are intercepted in-process; the fixture does not listen on a network port. API responses come from the real website Worker routes and a disposable, synthetic SQLite workspace, with outbound Worker fetches disabled. Two original responses are held at the test transport boundary to exercise ordinary late results. The initial scoped result page is shortened to two real rows to exercise older-task search without hundreds of fixture rows.

With Node 24, installed project dependencies, Chrome and Python Playwright 1.62.0:

```sh
npm run gen
./node_modules/.bin/vite build --config web/vite.config.ts
python tests/browser/work_only_browser.py --chrome "$(command -v google-chrome)" --out "$(mktemp -d)"
```

The dedicated read-only PR workflow retains the tested HEAD, browser version and synthetic outcomes. It checks presentation, not access control. No service account, user profile, actual workspace, secret, public fixture, or deployment is used.
