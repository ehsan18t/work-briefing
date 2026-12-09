# Review findings: status and work log

These are the findings from the swarm review of commit `3f1848a` (9 December 2026). Claude checked each claim against the code at `75bb0c1`, after the search change. Each finding below has a verdict, a plain explanation, where it lives, the planned fix and the test that proves it. When you fix one, change its status in the table and add a line to the [work log](#work-log).

Deliberate trade-offs are in [DECISIONS.md](DECISIONS.md); nothing here is one of them. Line numbers are from `75bb0c1` and drift as the code changes, so search for the function name when they no longer match.

**Statuses:** `Open` · `In progress` · `Fixed (commit)` · `Won't fix (reason)`

**Verdicts:** *Confirmed*: the failure happens as described. *Confirmed, overstated*: the code fact is right but the impact is smaller than the review said. *Partly confirmed*: one part held and another did not.

## Before the full backfill

A full backfill writes far more than a normal refresh: it splits its write into several transactions and runs the AI on a large backlog. Fix these first: **V-02/26, V-01, V-08, V-12, V-13**, then **V-11**. Fix **V-10** before a new user (such as your daughter) sets up GitHub.

## Status

| ID | Priority | Area | Title | Status |
| --- | --- | --- | --- | --- |
| [V-01](#v-01) | P1 | Write-back | A runner task can overwrite a task just added on the website or by the bot | Fixed |
| [V-02/26](#v-0226) | P1 | Write-back | A retry after a partial write duplicates tasks | Fixed |
| [IMP-01](#imp-01) | P1 (admin only) | Import | Import into a populated workspace overwrites unrelated tasks | Fixed |
| [V-03](#v-03) | P2 | Settings | The website accepts timezones the runner rejects | Fixed |
| [V-06/07](#v-0607) | P2 | Public logs | Some runner output and errors escape quiet mode | Fixed |
| [V-08](#v-08) | P2 | Snapshot | A task added during the download makes the refresh fail | Fixed |
| [V-10](#v-10) | P2 | Discovery | GitHub with no repositories chosen can never list any | Fixed |
| [V-11](#v-11) | P2 | AI | A partly rejected AI reply is reported as "ok" | Fixed |
| [V-12](#v-12) | P2 | Backfill | A source connected later misses the first-run backfill | Fixed |
| [V-13](#v-13) | P2 | AI | A model outage retries every transcript; a chunk-size error fails the run | Fixed |
| [V-15](#v-15) | P2 | Bot | Two simultaneous adds with the same `op_id`: one fails | Fixed |
| [V-16](#v-16) | P2 | Tasks | A stale complete or reopen returns 422 instead of 409 | Fixed |
| [V-17](#v-17) | P2 | Tasks | Impossible dates such as 2026-02-31 are accepted | Fixed |
| [V-18](#v-18) | P2 | Settings | Invalid saved settings load as defaults and can be saved over | Fixed |
| [V-29](#v-29) | P2 (low impact) | Discovery | Discovery writes ignore the run's claim; a capped list deletes entries | Fixed |
| [V-37](#v-37) | P3 | Sign-in | A stale Settings tab can connect Google to another signed-in account | Open |
| [V-38](#v-38) | P3 | Web security | Static pages lack security headers; links are not checked | Open |
| [V-14](#v-14) | P3 | Reliability | One network error fails a source; a failed dispatch shows an error | Open |
| [V-27](#v-27) | P3 | Cron | Request budget per cron run; morning day marked before the run exists | Open |
| [V-32](#v-32) | P3 | Sign-in | Non-English display names are stored garbled | Open |
| [V-33](#v-33) | P3 | Google | The revoke call puts the refresh token in the URL | Open |
| [V-39](#v-39) | P3 | Google | A grant without source permissions shows as connected; broker generation | Open |
| [V-04](#v-04) | P3 | Web | One malformed cookie breaks every request | Open |
| [V-31](#v-31) | P3 | Admin | The admin command makes database tokens that never expire | Open |
| [V-34](#v-34) | P3 | Ranking | A malformed date crashes the brief | Open |
| [V-36](#v-36) | P3 | Performance | The brief rebuilds a date formatter for every date | Open |
| [V-19/20/21](#v-192021) | P4 | Connectors | Drive, Jira and Gmail search values are not escaped | Open |
| [V-22](#v-22) | P4 | Docs | Troubleshooting calls `JIRA_SITE` a variable | Open |
| [V-28](#v-28) | P4 | Bot | MCP protocol and tool-schema gaps | Open |
| [V-30](#v-30) | P4 | Write-back | Retry exhaustion raises the wrong error type | Open |
| [V-24](#v-24) | P4 (decide) | Supply chain | Runner dependencies are not pinned | Open |
| [V-05](#v-05) | P4 | Provisioning | Two first sign-ins at once leave a spare database | Open |
| [V-09](#v-09) | P5 | Migrations | Migrate stops at the first failing workspace | Open |
| [V-23](#v-23) | P5 | GitHub | Timeline lookup stops at 5 pages | Open |
| [V-25](#v-25) | P5 | Connectors | URL and redirect tidy-ups | Open |
| [V-35](#v-35) | P5 | GitHub | Some unnecessary API calls | Open |

---

## P1: task loss or duplication

### V-01

**A runner task can overwrite a task just added on the website or by the bot.** · Confirmed · P1 · Also leaves F-01 partly fixed.

- **What happens:** The runner creates task `T-050` locally. Before writing, it checks that `T-050` is still free in the database. If you add a task on the website (or the bot does) between that check and the moment the merge re-reads the rows, your task also gets `T-050`. The merge then sees a row that the runner did not start from and treats the runner's version as the new value. The revision guard passes, because it compares against the row it just read. Your task is replaced, and its `op_id` now points at the runner's task.
- **Where:** `jobs/snapshot.py:115` (`_renumber_collisions`), `jobs/snapshot.py:270` (`merged = mine if was is None ...`).
- **Fix:** In `_write_back`, if a `tasks` row is new to the runner (`was is None`) but already exists in the database and is not identical to the runner's row, raise `WriteConflict`. The retry runs `_renumber_collisions` again, which now sees the clash and gives the runner's task a new ID.
- **Test:** Insert a website task with the runner's new ID after `_renumber_collisions` and before `_fetch_remote` (patch `_fetch_remote`). Both tasks must survive, and the website task's `op_id` must still return it.

### V-02/26

**A retry after a partial write duplicates tasks.** · Confirmed · P1 · **Matters for the full backfill.**

- **What happens:** A write with more than 2,000 statements or 4 MB is split into several transactions. A large backfill does this. If chunk 1 commits new tasks and chunk 2 then hits a conflict, `write_back` retries from the start. The base file has not moved, so the runner still thinks its new tasks are unwritten. `_renumber_collisions` finds them "taken" (by the runner's own chunk 1), gives them new IDs, and inserts them again. The same happens when Turso commits a batch but the response is lost: `Hrana._post` resends the batch, the re-insert fails on the unique ID, and the retry renumbers.
- **Where:** `jobs/snapshot.py:223` (retry loop), `jobs/snapshot.py:306` (`_send` chunking), `jobs/hrana.py:77` (transport retry).
- **Fix:** In `_renumber_collisions`, a taken ID whose database row is identical to the runner's row (all columns) is the runner's own write, not a clash, so it is not renumbered. The merge then sees `merged == theirs` and skips it. This needs no receipt table. Other tables already handle a replay this way.
- **Test:** Force a conflict in the second chunk (patch `CHUNK_STATEMENTS` small), and separately simulate a lost response that the client resends. Assert one copy of each task, consistent `raw_items` markers, and a successful finish.

### IMP-01

**Import into a populated workspace overwrites unrelated tasks.** · Confirmed · P1, but only for the admin `import` command.

- **What happens:** `jobs/admin.py import` upserts local rows by ID into the downloaded copy. If the hosted workspace already has a `T-001` that is a different task, the local `T-001` replaces it. Hosted-only columns such as `planned_date` stay attached, and the count check prints `OK` because counts did not change.
- **Where:** `jobs/admin.py:133` (`cmd_import`), `jobs/admin.py:188` (count check).
- **Fix:** Before writing, compare IDs present on both sides. If any clash where `source_id`, `created_at` or `title` differ, stop and list them. A rerun of the same import (rows equal) stays allowed.
- **Test:** Import into a workspace with an unrelated `T-001`: it must stop without writing. Running the same import twice must still pass.

## P2: broken behavior worth fixing

### V-03

**The website accepts timezones the runner rejects.** · Partly confirmed · P2

- **What happens:** Tested: the website accepts `+05:30` and `PST`, Python's `ZoneInfo` rejects both. Once saved, every refresh fails with a settings error until the timezone is changed. The review's second claim, that null lists are handled differently, did not reproduce: both sides reject explicit nulls.
- **Where:** `worker/src/settings.ts:48` (`validTimezone`), `jobs/settings.py:66`.
- **Fix:** In the Worker, also reject offsets (`+05:30`) and bare abbreviations that are not IANA names: accept `UTC`, `GMT`, `Etc/...` and names containing `/`, after the existing `Intl` check.
- **Test:** Shared cases in both test suites: `Asia/Dhaka`, `UTC`, `US/Eastern`, `Etc/GMT-6` accepted; `+05:30`, `PST` rejected.

### V-06/07

**Some runner output and errors escape quiet mode.** · Confirmed (no private data shown to leak) · P2, since runner logs are public.

- **What happens:** Quiet mode silences only the engine block (`Log.engine`). Repository and Jira listing (`save_discovered`), the workspace open and status reads run outside it, so a warning or print there reaches the public log. In `main`, building the database client, the outdated-fork `finish` and temporary-folder cleanup are outside the error handling, so an error there prints a Python traceback.
- **Where:** `jobs/refresh.py:65` (`engine`), `jobs/refresh.py:405` (`save_discovered` call), `jobs/refresh.py:513` (`main`).
- **Fix:** In quiet mode, wrap the whole job in the same redirection (the `[job]` logger keeps its own handle on the real stdout, so it still prints). Put one top-level `try` around `main` that logs only a category and returns 1.
- **Test:** Inject sentinel text through `warnings.warn`, `logging`, `print` in discovery, and an exception at setup, finish and cleanup. Assert stdout and stderr contain only `[job]` lines.

### V-08

**A task added during the download makes the refresh fail.** · Confirmed · P2

- **What happens:** `download` copies `sync_state` (which holds `next_task_seq`) before `tasks`. A task added on the website between those two reads is in the local copy, but the counter is old. The engine then allocates that same ID and fails on the unique key before anything is written.
- **Where:** `jobs/snapshot.py:19` (`ENGINE_TABLES` order), `core/db.py:340` (`allocate_task_id`).
- **Fix:** After the download, set the local `next_task_seq` to at least the highest copied `T-` number plus one.
- **Test:** Add a task between the two reads (patch the remote), then allocate an ID locally: it must be fresh.

### V-10

**GitHub turned on with no repositories chosen can never list any.** · Confirmed · P2 · **Fix before a new user sets up.**

- **What happens:** With GitHub on and no repositories chosen, `mark_unconfigured` switches GitHub off for the run. Discovery checks the same flag, so it skips listing repositories, and `save_discovered` deletes the old list. The picker stays empty, so you can never choose a repository, and nothing changes on the next run.
- **Where:** `jobs/refresh.py:325`, `jobs/discover.py:63`, `jobs/refresh.py:346` (`save_discovered`).
- **Fix:** Decide discovery from the user's setting and the token alone, recorded before `mark_unconfigured` changes the flags. Sync stays "not configured" until a repository is chosen.
- **Test:** GitHub on, a token present, no repositories: the source reports "not configured", and repositories are listed for the picker.

### V-11

**A partly rejected AI reply is reported as "ok".** · Confirmed · P2 · Leaves F-09 partly fixed.

- **What happens:** After its retries, `process_chunk` saves the valid part of a reply and leaves the rest pending. The hosted job ignores the returned report and only counts `PatchError`, so AI shows `ok` and the run `succeeded`, though items still wait.
- **Where:** `app.py:305` (`process_chunk`), `jobs/refresh.py:465`.
- **Fix:** After the chunk loop, every group has been tried, so any raw item still unprocessed was rejected. If `pending` is above zero after a normal finish, mark AI `partial` with the count.
- **Test:** Feed a reply with one valid and one invalid entry. The valid task is saved, the rejected item stays pending, and the run reports `partial`.

### V-12

**A source connected later misses the first-run backfill.** · Confirmed · P2 · **Matters for the full backfill.**

- **What happens:** The first-run backfill (`collector.initial_backfill_days`) applies only when the workspace has no earlier `succeeded` or `partial` run. If Gmail, Chat or Drive was not connected then, it gets only its normal lookback when it is connected later.
- **Where:** `jobs/refresh.py:255` (`backfill_days`).
- **Fix:** Also use the first-run window when any enabled source has no read position yet (no `last_sync_*` cursor). The other sources re-read that window too, but already-collected items are skipped by their keys, so nothing doubles. An explicit backfill request still wins.
- **Test:** A partial earlier run, Gmail with a cursor, Chat without one: the next run uses the first-run window.

### V-13

**A model outage retries every transcript, and a chunk-size error fails the run.** · Confirmed · P2

- **What happens:** In `extract_pending_transcripts`, a `RuntimeError` (the model failed after its own retries) moves on to the next transcript, which retries again. With five transcripts and the model down, that is five rounds of four attempts each, using allowance and minutes. Separately, `chunk_budget` raises `ValueError` when the prompt leaves too little room. The hosted job catches only `RuntimeError`, so the run is marked `failed` although the sync was saved.
- **Where:** `app.py:282` (`extract_pending_transcripts`), `app.py:182` (`chunk_budget`), `jobs/refresh.py:465` (`extract`).
- **Fix:** Stop the transcript loop on a `RuntimeError` from the model (keep skipping a single bad transcript on `TranscriptError`). In `extract`, report a `ValueError` from `chunk_budget` as an AI problem ("chunk too small for the open tasks") rather than a failed run.
- **Test:** A model that always fails: one transcript is attempted, the run is `partial`. A tiny chunk size: AI reports the problem, the run is `partial`, and the sync is kept.

### V-15

**Two simultaneous bot adds with the same `op_id`: one fails.** · Confirmed · P2

- **What happens:** `addTask` looks up the `op_id` before allocating. Two calls at once both miss the lookup. One commits; the other's transaction fails on the `operations` unique key and returns a 500, instead of returning the task the first one created.
- **Where:** `worker/src/tasks.ts:411` (`addTask`).
- **Fix:** On a failure, look up the `op_id` again and return its task if it exists.
- **Test:** Two concurrent adds with the same `op_id` both return the same task ID, and only one task exists.

### V-16

**A stale complete or reopen returns 422 instead of 409.** · Confirmed · P2

- **What happens:** `setStatus` checks "already closed" or "not closed" before the revision. A client that completes a task another client already completed gets 422 without the current task, instead of the documented 409 with the latest values.
- **Where:** `worker/src/tasks.ts:568` (`setStatus`).
- **Fix:** If the sent revision differs from the current one, return the same 409 (with the task) that `guarded` returns, before checking the status.
- **Test:** Complete at revision 1, then complete again at revision 1: 409 with revision 2.

### V-17

**Impossible dates such as 2026-02-31 are accepted.** · Confirmed (tested) · P2

- **What happens:** `checkDate` uses `Date.parse`, which rolls `2026-02-31` over to 3 March. The value is stored as typed, the website shows March, and Python cannot parse it.
- **Where:** `worker/src/tasks.ts:386` (`checkDate`).
- **Fix:** Require `new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v`.
- **Test:** `2026-02-31`, `2026-04-31` and `2026-02-29` rejected; `2024-02-29` accepted, on add and edit.

### V-18

**Invalid saved settings load as defaults and can be saved over.** · Confirmed · P2 · A trap for the next settings change.

- **What happens:** If the stored settings fail validation, `loadSettings` returns the defaults with the stored version. The Settings page shows defaults, and saving writes them over your real settings. The brief also ranks with default settings (timezone, morning hour). Removing or renaming any setting in a future version triggers this, because unknown setting names are rejected. The runner refuses the same settings, so refreshes stop too.
- **Where:** `worker/src/tasks.ts:26` (`loadSettings`), the settings API in `worker/src/api.ts`, `jobs/settings.py` (`validate`).
- **Fix:** When reading stored settings (not when saving), drop unknown keys in both validators and fill missing ones from defaults. If they still fail, return an explicit error, so the page refuses to save over them, instead of returning defaults.
- **Test:** A stored row with an obsolete key and a custom timezone loads with the timezone kept, and saving keeps it.

### V-29

**Discovery writes ignore the run's claim, and a capped list deletes entries.** · Confirmed · P2 by the review, low impact in practice · Leaves F-03 partly fixed for this path.

- **What happens:** `save_discovered` writes without the claim guard, so a run whose claim expired can still write picker options. Listings stop at 5 pages (500 entries), and the cleanup deletes every entry not in this listing, so a repository beyond the cap disappears from the picker. Only picker options are affected; chosen repositories live in settings.
- **Where:** `jobs/refresh.py:346` (`save_discovered`), `jobs/discover.py` (`MAX_PAGES`).
- **Fix:** Use the checkpoint guard for these transactions. Have the listing functions report whether they hit the cap, and skip the cleanup when they did.
- **Test:** An expired claim writes nothing. A listing that hits the cap keeps older entries.

## P3: confirmed, lower impact

### V-37

**A stale Settings tab can connect Google to another signed-in account.** · Confirmed · P3 · Leaves F-12 partly fixed for this action.

- **What happens:** The Connect Google link goes straight to `/auth/google/start`, which uses whoever is signed in now. If another tab switched the browser to a different account, the stale tab connects Google into that account's workspace. On a shared family computer, one person's Google data could land in the other's workspace.
- **Where:** `web/src/pages/Settings.tsx:632`, `worker/src/auth.ts` (`/auth/google/start`).
- **Fix:** Add the page's account to the link (`&account=<email>`), and have the start route refuse with a "signed in as someone else" page when it differs from the session's account.
- **Test:** Render as A, switch the session to B, follow the link: it is refused before Google is contacted.

### V-38

**Static pages lack security headers, and links are not checked.** · Confirmed · P3

- **What happens:** `index.ts` adds `X-Frame-Options`, `nosniff` and the referrer policy only to `/api`, `/auth` and `/mcp`. The website's pages come from `env.ASSETS.fetch` without them, so another site could frame the page and trick clicks on buttons such as **Revoke all** or **Turn off**. Links from source data (`url`, `link`, `html_url`) are rendered without checking the scheme; React 19 already blocks `javascript:` links, so that part is defense in depth.
- **Where:** `worker/src/index.ts:27`, `worker/src/tasks.ts:316` (`sourceLink`), the `href` uses in `web/src/`.
- **Fix:** Wrap the assets response with `secure()` (and add a basic Content-Security-Policy). Keep only `http`/`https` links on the server.
- **Test:** The page response carries `X-Frame-Options: DENY`; a `javascript:` link comes back empty.

### V-14

**One network error fails a source, and a failed dispatch shows an error.** · Confirmed · P3

- **What happens:** GitHub retries HTTP errors but not network errors. Jira and the Google token broker do not retry at all. One dropped connection marks that source failed for the run; the next run recovers. On the website, if the request to GitHub to start the workflow throws, the run is queued but the page shows an error. The 15-minute cron retries it.
- **Where:** `connectors/github.py:24` (`_github_get`), `connectors/jira.py`, `jobs/broker.py:21` (`fetch_token`), `worker/src/runs.ts:158` (`dispatch`).
- **Fix:** Retry network errors twice with backoff in the three clients. In `dispatch`, catch the error, record "will be retried" on the run, and return the queued run.
- **Test:** One network failure then success, per client. A failing dispatch fetch returns the queued run, not an error.

### V-27

**Request budget per cron run, and the morning day is marked before the run exists.** · Confirmed · P3 (2 users today)

- **What happens:** For each user, the cron makes about 4 outgoing requests when idle and about 14 when it starts a refresh. Cloudflare's free plan allows 50 per invocation, so about 12 idle users is the limit. Separately, `last_scheduled_day` is saved before `requestRun`; if that fails, the morning refresh is skipped for the day.
- **Where:** `worker/src/runs.ts:212` (`scheduled`), `worker/src/runs.ts:226`.
- **Fix:** Save the day after `requestRun` succeeds (`requestRun` already avoids duplicates). Before adding users, combine the per-user reads into one batch, or spread users across cron runs.
- **Test:** A failing `requestRun` leaves the day unmarked; count requests per user in a mocked cron.

### V-32

**Non-English display names are stored garbled.** · Confirmed · P3

- **What happens:** `identity` decodes the ID token with `atob` and parses the result directly. `atob` returns bytes as Latin-1 characters, so a Bangla or accented name is stored garbled.
- **Where:** `worker/src/google.ts:64` (`identity`).
- **Fix:** Decode the base64url to bytes and read them with `TextDecoder("utf-8")` before `JSON.parse`.
- **Test:** A token with a Bangla name and one with accents round-trip unchanged.

### V-33

**The revoke call puts the refresh token in the URL.** · Confirmed · P3

- **What happens:** Disconnect calls `https://oauth2.googleapis.com/revoke?token=...`. URLs are more likely than bodies to be kept in logs along the way.
- **Where:** `worker/src/google.ts:131` (`disconnect`).
- **Fix:** Send `token=...` as a form-encoded POST body.
- **Test:** A mocked fetch sees no token in the URL; disconnect still clears the stored token.

### V-39

**A grant without source permissions shows as connected, and the broker takes the first generation it sees.** · Confirmed · P3

- **What happens:** If you untick every source permission on Google's consent screen, the callback still saves the connection as `connected`, and each source then fails with a permission error on the next run. Separately, the broker remembers the connection generation of its first token rather than the one the run started with. If Google is reconnected in that gap, the run reads with the new connection; the write guard still blocks its writes, so only the run is wasted.
- **Where:** `worker/src/google.ts:99` (`saveConnection`), the callback in `worker/src/auth.ts`, `jobs/broker.py` (`Broker`).
- **Fix:** In the callback, compare granted scopes with the enabled sources and show a page when none were granted. Pass the run's starting generation to `Broker` and refuse a different one.
- **Test:** Identity-only consent shows the page and is not saved as connected. A generation change before the first token stops the run.

### V-04

**One malformed cookie breaks every request.** · Confirmed · P3

- **What happens:** `cookies` calls `decodeURIComponent` on every value. A malformed value (for example `%E0%A4`) throws, so every API and sign-in request from that browser fails with 500 until the cookie is cleared.
- **Where:** `worker/src/http.ts:43` (`cookies`).
- **Fix:** Skip a value that fails to decode.
- **Test:** A valid session next to a malformed unrelated cookie still works; a malformed session cookie reads as signed out.

### V-31

**The admin command makes database tokens that never expire.** · Confirmed · P3 · Leaves F-11 partly fixed.

- **What happens:** `jobs/admin.py db-token` requests `expiration=never` and sets `db_token_at` without `db_token_expires`, so the website shows no expiry warning for it.
- **Where:** `jobs/admin.py:87` (`db_token`), `jobs/admin.py:225` (`cmd_db_token`).
- **Fix:** Request `expiration=90d` and save `db_token_expires`, as the website does.
- **Test:** A mocked platform call receives `90d`, and the expiry date is saved.

### V-34

**A malformed date crashes the brief.** · Partly confirmed · P3

- **What happens:** A stored timestamp that does not parse gives `NaN`, and `dayIn` then throws `RangeError`, so the whole brief fails. The review also flagged negative offsets (`-05:00`) being read as local time: that is real, but Python ranks the same way (parity holds), and calendar times usually arrive in the user's own zone.
- **Where:** `worker/src/ranking.ts:40` (`parseIso`), `worker/src/ranking.ts:50` (`dayIn`), `core/ranking.py:40`.
- **Fix:** Treat an unparseable date as missing (no deadline) in both rankers. Recognize negative offsets in `due_day`/`dueDay` together, if at all, so parity holds.
- **Test:** A task with `due_date = "garbage"` still renders the brief; the shared fixture gains malformed and negative-offset cases.

### V-36

**The brief rebuilds a date formatter for every date.** · Confirmed as a cost; the "over the limit at 400–500 tasks" claim is not shown · P3

- **What happens:** `dayIn` and `hourIn` create a new `Intl.DateTimeFormat` on every call. That is slow; locally, 500 tasks with full timestamps took about 38 ms. Workspaces today have about 113 tasks.
- **Where:** `worker/src/ranking.ts:50`, `worker/src/tasks.ts:102` (`brief`).
- **Fix:** Cache one formatter per timezone.
- **Test:** A ranking benchmark with 500 tasks and offset timestamps stays under a few milliseconds.

## P4 and P5: hardening and tidy-ups

### V-19/20/21

**Drive, Jira and Gmail search values are not escaped.** · Confirmed code facts; impact limited to your own data · P4

- **What happens:** Drive folder IDs go into the query unescaped, and title keywords strip quotes but not backslashes. Jira project keys go into JQL in quotes without escaping. Gmail's `exclude_query` is appended as-is and sender names are only partly escaped. A bad or hostile settings value can change which of *your own* items are read, with your own tokens; it cannot reach another user.
- **Where:** `connectors/drive.py:340`, `connectors/jira.py:124`, `connectors/gmail.py:213`.
- **Fix:** Validate folder IDs (`[A-Za-z0-9_-]+`) and project keys (`[A-Z][A-Z0-9_]+`); escape `\` and `'` in Drive literals; wrap `exclude_query` in parentheses.
- **Test:** Hostile values are rejected or neutralized while the date clauses stay in force.

### V-22

**Troubleshooting calls `JIRA_SITE` a variable.** · Confirmed · P4

- **Where:** `docs/RUNNER_SETUP.md` ("Jira: Blocked" row). Setup correctly says secret.
- **Fix:** Say "secret". Also check the button names in the guide against Settings ("Reconnect Google", "New token").

### V-28

**MCP protocol and tool-schema gaps.** · Confirmed · P4

- **What happens:** `add_task`'s schema omits `project`, which the server accepts. An unknown tool returns a tool result with `isError` rather than a protocol error. The `MCP-Protocol-Version` header is not checked. A malformed `run_id` in `get_refresh_status` silently returns the latest run.
- **Where:** `worker/src/mcp.ts:49` (`add_task` schema), `worker/src/mcp.ts:181` (`get_refresh_status`), `worker/src/mcp.ts:187` (unknown tool).
- **Fix:** Add `project` to the schema; return JSON-RPC error `-32602` for an unknown tool; answer 400 for an unsupported protocol header; reject a malformed `run_id`.
- **Test:** One case per behavior, ideally with the client you use.

### V-30

**Retry exhaustion raises the wrong error type.** · Confirmed · P4

- **What happens:** On the last attempt, `write_back` re-raises the raw `DatabaseError`, so its `WriteConflict` line is never reached. No caller depends on the difference today.
- **Where:** `jobs/snapshot.py:223`.
- **Fix:** Raise `WriteConflict(...) from exc` on the last attempt.

### V-24

**Runner dependencies are not pinned.** · Confirmed · P4 · **Your decision.**

- **What happens:** `requirements.txt` uses version ranges, so two runs of the same commit can install different packages while holding the runner's secrets.
- **Fix options:** A hashed lock file (`pip-compile --generate-hashes` or `uv pip compile`) used by CI and the refresh workflow, updated deliberately. This is safer but more upkeep. If declined, record it in DECISIONS.md.

### V-05

**Two first sign-ins at once leave a spare database.** · Confirmed · P4

- **What happens:** `provision` creates and migrates the database before inserting the user row. Two first sign-ins at the same moment create two databases; one user row wins and the other database is orphaned.
- **Where:** `worker/src/users.ts:119` (`provision`).
- **Fix:** If the user insert fails on the unique email, delete the database just created and use the existing user.

### V-09

**Migrate stops at the first failing workspace.** · Confirmed, overstated · P5

- **What happens:** `admin migrate` lists workspaces once and stops at the first error. The rollout race the review describes needs a brand-new user's first sign-in during the few minutes of a deploy.
- **Where:** `jobs/admin.py:103` (`cmd_migrate`).
- **Fix:** Continue past a failure, report each workspace, and exit non-zero if any failed.

### V-23

**The timeline lookup stops at 5 pages.** · Confirmed, overstated · P5

- **What happens:** `_my_request_time` reads at most 500 timeline events, oldest first, so a re-request on a pull request with more events is missed. The task then stays closed, which is the cautious outcome in D-56.
- **Where:** `connectors/github.py:52`.
- **Fix:** If needed, read the last page first (via the `Link` header).

### V-25

**URL and redirect tidy-ups.** · Confirmed, overstated · P5

- **What happens:** Jira compares only the origin but keeps the configured path in its requests; the token still goes only to the pinned host. The runner-repository check accepts `..` segments, but requests stay on GitHub. The GitHub client lacks the same-host redirect guard Jira has.
- **Where:** `jobs/refresh.py` (`mark_unconfigured`), `connectors/jira.py`, `worker/src/runs.ts:43` (`connectRunner`), `connectors/github.py:24`.
- **Fix:** Build Jira URLs from the pinned origin; reject `.` and `..` repository segments; use the `SAME_HOST` opener for GitHub.

### V-35

**Some unnecessary GitHub calls.** · Confirmed, overstated · P5

- **What happens:** The timeline call can run for pull requests whose review state cannot change, and some loops have no page cap. This costs API calls only.
- **Where:** `connectors/github.py` (pull request scan).
- **Fix:** Call the timeline only for a closed review task that could reopen. When adding page caps, mark the listing incomplete so nothing is closed because of missing data.

---

## Work log

Add a line for each change: date, IDs, commit, and anything a later reader needs.

| Date | IDs | Commit | Notes |
| --- | --- | --- | --- |
| 2026-12-09 | all | — | Findings checked against `75bb0c1` and recorded here. Nothing fixed yet. |
| 2026-12-09 | V-02/26 | `fc75edf` | Skip renumbering in `_renumber_collisions` when the remote task row already matches the local row identically. |
| 2026-12-09 | V-01 | `4dc3081` | Raise `WriteConflict` in `_write_back` when a new runner task collides with a different remote row, and retry `WriteConflict` in `_is_conflict`. |
| 2026-12-09 | IMP-01 | `8362c6e` | Check for conflicting task and note IDs before writing in `admin.cmd_import`; rerunning the same import stays allowed. |
| 2026-12-09 | V-08 | `432e771` | Clamp local `next_task_seq` in `snapshot.download` to at least the highest downloaded `T-` number plus one. |
| 2026-12-09 | V-10 | `ed23100` | Record discovery eligibility before empty-repos disables GitHub sync (keeping Jira pinned to `JIRA_SITE`) so GitHub can list repositories for the picker. |
| 2026-12-09 | V-29 | `838a396` | Guard `save_discovered` transactions with the run's claim guard, return `Listing(items, complete)` from `jobs.discover`, and skip deleting older options when capped. |
| 2026-12-09 | V-12 | `91da328` | Use `initial_backfill_days` in `backfill_days` when any enabled cursor-based source (`gmail`, `chat`, `drive_transcripts`) has no `last_sync_*` cursor yet. |
| 2026-12-09 | V-13 | `fecc232` | Stop `extract_pending_transcripts` on model `RuntimeError` (keep skipping `TranscriptError`), and catch `chunk_budget` `ValueError` in `Job.extract` as a partial run with synced data kept. |
| 2026-12-09 | V-11 | `0703b86` | Count unprocessed raw items and unbundled extracted transcripts in `Job.pending`, and mark AI `partial` when any remain after normal extraction. |
| 2026-12-09 | V-06/07 | `2916811` | Wrap the entire `refresh.main` in nestable quiet-mode redirection (`os.devnull`) and a top-level `try` that logs only the error category. |
| 2026-12-09 | V-03 | `10b85d2` | Require canonical IANA timezone names (`UTC`, `GMT`, or `Area/Location`) in `worker/src/settings.ts` to match Python `ZoneInfo`, with shared tests in both suites. |
| 2026-12-09 | V-15 | `5b237b6` | Re-query `operations` by `op_id` on `DbError` inside `addTask` so concurrent retries return the existing task instead of failing with 500. |
| 2026-12-09 | V-16 | `8809de0` | Validate `revision` and return 409 with the latest task in `setStatus` before checking whether the task is already open or closed. |
| 2026-12-09 | V-17 | `208dba4` | Verify parsed UTC ISO date round-trips to the input string in `checkDate` (and date-only search bounds) so rolled-over dates like `2026-02-31` are rejected with 422. |
| 2026-12-09 | V-18 | `67a8b64` | Drop unknown keys when reading stored settings in both validators (`dropUnknown`/`drop_unknown`), raise an explicit `invalid_settings` error in `loadSettings` instead of returning defaults, and keep `/api/me` resilient. |
| 2026-12-09 | all P1/P2 | — | Claude reviewed the 15 fixes above: 13 correct, 2 needed a follow-up (next lines). |
| 2026-12-09 | V-12 | follow-up | A source that never saves a read position (it keeps failing) re-read the first-run window on every run. Now each source gets it once (`initial_backfill:<cursor>` in `sync_state`); switching Google accounts clears the markers. |
| 2026-12-09 | V-18 | follow-up | Unreadable settings made every endpoint return 500, including the Settings page needed to fix them. Now `loadSettings` returns the defaults with `invalid` set: the brief keeps working, and the Settings page shows a red warning before anything is saved over them. |
