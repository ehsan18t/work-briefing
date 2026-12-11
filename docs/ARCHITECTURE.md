# Architecture & Specification

**Core principle: The AI extracts facts from unstructured communication. Deterministic code owns task identity, live API state, ranking, checklists, recurrence, notifications, and search.**

---

## 1. System Overview

In hosted mode, Work Briefing splits responsibilities across three free-tier services so everything keeps running while your laptop is off:

```text
                    +-------------------------------------------+
                    |             Cloudflare Worker             |
                    |  - Web App (React/Mantine static assets)  |
                    |  - REST API (/api/*) & Auth (/auth/*)     |
                    |  - MCP Server (/mcp, 26 tools)            |
                    |  - Google OAuth Token Broker              |
                    |  - Telegram Webhook (/api/telegram/...)   |
                    |  - 1-Minute Cron Trigger:                 |
                    |      * Every 1m: alerts, reminders, EOD   |
                    |      * Every 5m: live Calendar sync       |
                    |      * Every 15m: morning refresh trigger |
                    +-------------+---------------+-------------+
                                  |               |
                +-----------------+               +------------------+
                v                                                    v
   +-------------------------+                        +-----------------------------+
   |          Turso          |                        |   GitHub Actions Runner     |
   |  - wb-control (Worker)  |<--- snapshot & merge --|  .github/workflows/         |
   |  - wb-u-<id> per user   |                        |     refresh.yml             |
   +-------------------------+                        |  jobs/refresh.py -> Python  |
                                                      |  connectors + AI extraction |
                                                      +--------------+--------------+
                                                                     |
                                         +---------------------------+---------------------------+
                                         v                           v                           v
                                  Google Workspace                 GitHub                    Jira Cloud
                              (Gmail, Calendar, Chat,         (PRs & reviews)           (Single or multi-site)
                                 Drive, Meet Docs)
```

In local CLI mode (`app.py`), the same Python `connectors/` and `core/` modules read and write a local SQLite file (`workspace.db`) and render `briefings/LATEST.md`.

---

## 2. Database Tenancy and Data Model

### Multi-Tenant Isolation
* **Control database (`wb-control`):** Accessed only by the Cloudflare Worker. Stores allowlisted users (`email`, Google `sub`, `db_name`, `db_url`), hashed browser sessions, hashed MCP bearer keys, hashed runner job keys, and each user's encrypted GitHub runner dispatch token.
* **Per-user workspace database (`wb-u-xxxxxxxx`):** Each user gets their own Turso SQLite database. The GitHub Actions runner holds a database-scoped token (`TURSO_AUTH_TOKEN`) that can access only that single user's workspace database.

### Primary Entities and ID Formats

| Prefix | Table | Purpose |
| :--- | :--- | :--- |
| `T-xxx` | `tasks` | Work and personal tasks (from live APIs, AI extraction, web UI, MCP, or Telegram). Supports `scope` (`work` / `personal`), `priority` (`urgent` / `high` / `medium` / `low` / unset), `due_date`, `planned_date`, `repeat_rule`, markdown checklists in `notes`, `revision` optimistic locking, and `closed_token` reopen protection. |
| `F-xxx`, `I-xxx`, `L-xxx`, `W-xxx` | `notes` | Extracted non-task items: announcements/FYI (`F-`), reference info/advisories (`I-`), learning/updates (`L-`), and waiting-on-others commitments (`W-`). |
| `P-xxx` | `personal_notes` | Standalone pinned personal lists and notes (for example, shopping lists, medicine lists, or reference notes) with interactive checklist parsing. |
| `R-xxx` | `reminders` | Timed one-off or recurring reminders scheduled in UTC (`remind_at`), optionally linked to a `task_id`. |
| *(internal)* | `raw_items` | Collected emails, chat messages, calendar events, PRs, and Jira issues, keyed by platform ID (`source_key`). |
| *(internal)* | `transcripts` | Cached Google Meet Docs notes and transcripts, extracted once per document revision. |
| *(internal)* | `details` | Ticket and PR body descriptions stored separately from `raw_items` so editing a description never reopens a closed task. |
| *(internal)* | `settings` | Single JSON document validated against `schema/settings.json` (shared between Web UI, Worker, and Python). |
| *(internal)* | `telegram_connection`, `notification_log` | Linked private Telegram `chat_id` (verified via one-time token in `wb-control.telegram_links`) and deduplication log (`dedup_key`) so alerts never fire twice. |
| *(internal)* | `task_search` | SQLite trigger-maintained FTS5 trigram index enabling fast, typo-tolerant search across all historical tasks inside the Worker's 10 ms CPU budget. |

### Safe Concurrent Edits and Write-Back
The GitHub Actions runner downloads a local SQLite snapshot of the user's workspace database, runs the Python engine locally, and writes only changed rows back to Turso in transactional checkpoints.
* User-owned columns (`user_title`, `planned_date`, `priority`, `notes`, `scope`, `repeat_rule`, manual status) are protected by conditional updates and `revision` checks so a background refresh never overwrites edits you just made in the web app, Telegram, or MCP.
* The web UI and MCP use optimistic concurrency (`revision`): stale updates return HTTP `409 Conflict` with the latest task state.

---

## 3. Sources, Project Bindings, and Collection

### Project-Centric Configuration
Instead of mixing all repositories and chats into one global bucket, **Settings -> Projects** lets you define named projects. Each project can bind:
* Shorthand and matching keywords
* Specific Google Chat spaces and group chats (picked from discovered spaces in the UI, excluding noise/meeting-only chats you do not select)
* Specific GitHub repositories (`owner/repo`)
* A dedicated Jira Cloud site (`https://<site>.atlassian.net`), email, project keys, and handed-off statuses (for example `QA` or `In Review`)

This gives both the deterministic connectors and the AI extraction prompt clear boundaries between separate projects and clients.

### Deterministic vs. AI-Extracted Items
* **Tracked directly by code (`core/structured.py`, no AI):**
  * Jira issues assigned to you (site-qualified browse URL after the [Jira identity cutover](JIRA_IDENTITY.md); `jira:KEY` in compatible legacy workspaces)
  * GitHub PR review requests (`review:owner/repo#N`) and your own open PRs needing work (`github:owner/repo#N`)
  * Unanswered Google Calendar invitations (`rsvp:series`)
  * These open and close automatically based on live API state. If you manually close a review request, it only reopens if a new review request occurs after closure.
* **Extracted by AI (`core/groups.py`, `core/extract.py`, `core/review.py`):**
  * Google Chat threads and DMs (with parent-message context when older threads wake up)
  * Gmail threads (with ignored senders, promotions/social excluded, and quoted reply text stripped)
  * Google Meet Docs notes and transcripts (multi-tab Markdown export)

### Multi-Attachment and Late-Shared Meeting Transcripts
Google Meet can attach multiple Docs to a single meeting (for example, when transcription is toggled off and back on) or share notes hours after the meeting ends.
* The Drive connector reads **every** Doc attachment on a calendar event rather than stopping at the first error or missing file.
* Events from the last **3 days** are re-checked on subsequent syncs so late-shared transcripts are picked up automatically while still skipping empty, brief, or already-extracted docs.

### Chunking, Context, and Validation
* **Whole-conversation groups:** Chat threads, DM sessions (gaps under 4 hours), email threads, and meetings stay intact as atomic groups. Groups referencing the same PR or Jira key are clustered together (up to 25% of a chunk).
* **PR and ticket context (`about`):** Each chunk includes compact summaries of PRs and Jira tickets mentioned in those messages (up to 8% of the chunk) so the AI understands what is being discussed without creating duplicate tasks.
* **Strict reply verification:** The AI must return one valid JSON object matching `core/prompts.py`. Every input message alias must appear either as evidence for an action or under an explicit ignore reason. Due dates require verbatim wording from the source message. Direct mentions, DMs, and meeting commitments where you are named cannot be bulk-ignored.
* **Post-extraction review (`core/review.py`):** Checks open asks against newer messages, live PR/ticket states, and calendar events. Closes asks when linked PRs/tickets finish or your own message confirms completion; flags uncertain or stale items into **Still relevant?**.

---

## 4. Ranking, Scopes, and Views

Both `core/ranking.py` (Python) and `worker/src/ranking.ts` (TypeScript) implement the exact same deterministic ranking rules (verified by shared fixture tests):

| Tier | Matched when |
| :--- | :--- |
| **Handed off** | Jira status is in `handed_off_statuses` with no open PR waiting on you |
| **Still relevant?** | Flagged by review, overdue beyond `overdue_stale_days` (default 14), or undated and quiet for `quiet_days` (default 21) |
| **Now** | Overdue, production impact, blocks a release, due within `due_soon_days` (default 1), or marked `urgent` |
| **Today** | Someone is waiting on you, review requested, CI failing, merge conflicts or changes requested, blocks someone, Jira Highest, invite within `rsvp_days` (default 2), `planned_date <= today`, or marked `high` |
| **This week** | Due within `week_days` (default 7), Jira In Progress, QA requested, meeting commitments, or single upcoming invites |
| **Later** | Everything else, recurring invites, or items explicitly marked `low` priority |

Follow-up PR reviews (PRs you already reviewed once) automatically sort ahead of fresh first-time reviews.

### Work vs. Personal Scope
* Every task has a `scope` (`work` or `personal`).
* High-priority, urgent, or due-today personal tasks surface in your **Today -> Focus** view under **Personal priority & today** so important errands are not buried.
* Switching the scope filter to **Work only** hides personal tasks and pinned personal lists immediately (useful during screen shares).

---

## 5. Live Calendar Sync, Notifications, and Telegram Bot

The Cloudflare Worker runs a single `* * * * *` (every minute) Cron Trigger (`worker/src/index.ts`):

| Cadence | Task | Behavior |
| :--- | :--- | :--- |
| **Every 5 minutes (`:02`, `:07`, ...)** | `syncCalendarLive` | Calls Google Calendar API directly from the Worker (`now - 2h` to `now + 4d`), updates `raw_items`, and detects rescheduled, cancelled, or newly added (within 24h) timed meetings. Staggered off `:00/:15` peaks to stay well inside Workers subrequest limits. |
| **Every 1 minute** | `tickNotificationsForUser` | Checks upcoming meetings, custom reminders (`R-xxx`), and scheduled daily digests for Telegram-linked users. Right before any meeting reminder fires, `verifyCalendarEventLive` fetches that single event live from Google Calendar; if cancelled, declined, or moved, `raw_items` is updated and the stale alert is suppressed. |
| **Every 15 minutes** | `scheduled` | Checks whether each user's configured `morning_hour` has passed and dispatches their daily GitHub Actions refresh once per day. |

### Quiet Hours Rule
* **Meeting reminders** (default 10m and 1m before start), **imminent calendar change alerts** (for meetings within 2 hours), and **explicit timed reminders (`R-xxx`)** always fire, even during quiet hours or outside normal work hours.
* **Non-imminent calendar change alerts** (more than 2 hours away) and **automatic daily digests** (morning briefing, midday nudge, end-of-day check-in) respect quiet hours and optional weekday-only toggles.

### Telegram On-Demand Text and Voice Capture
Incoming Telegram webhooks (`/api/telegram/webhook`) are verified with constant-time `X-Telegram-Bot-Api-Secret-Token` validation and restricted to verified private 1-on-1 chats (`wb-control.telegram_links`). To preserve Gemini API quota, natural-language and voice parsing (up to 2 MB audio via **`gemini-3.5-flash-lite`**) runs only when explicitly invoked via `/ai <message>` (or `/ask` / `/voice`) or within a 5-minute armed capture window started by sending `/ai` alone (cancelable with `/cancel`). Plain text and voice messages outside `/ai` never call Gemini. Supported intents include adding tasks or reminders, updating/toggling checklists on tasks or personal lists, completing tasks, rescheduling today's tasks, updating notification settings, and searching tasks, lists, or meeting context.

---

## 6. MCP Server

The Worker exposes a Streamable HTTP / JSON-RPC MCP endpoint at `/mcp` authenticated via `Authorization: Bearer <bot-key>`.

| Category | Tools (26 total) |
| :--- | :--- |
| **Brief & Tasks** | `get_brief`, `search_tasks`, `get_task`, `add_task`, `edit_task`, `complete_task`, `drop_task`, `reopen_task`, `bulk_reschedule` |
| **Notes & Lists** | `dismiss_note`, `reopen_note`, `list_personal_notes`, `save_personal_note`, `edit_personal_note`, `delete_personal_note` |
| **Context & Memory** | `get_context`, `search_meetings` |
| **Reminders & Alerts** | `list_reminders`, `add_reminder`, `snooze_reminder`, `complete_reminder`, `delete_reminder`, `get_notification_settings`, `update_notification_settings` |
| **Refresh Control** | `request_refresh`, `get_refresh_status` |

---

## Money: one workspace, one base currency

Choose the base currency in Settings before recording any Money amounts. Opening Money and
adding categories do not lock the currency. Even an archived account, reversed entry, unpaid
obligation, or existing default monthly savings target does. If a nonzero default target is
the **only** amount, clear it in its original unit first; select the new unit in a separate save.
A refused change saves **none** of that settings document. No exchange or conversion is provided.

Each Money request uses the currency in force when the server reads its settings. Its writes
check that same unit at commit; totals check it within the database read snapshot. A bare
numeric request that first arrives **after** an allowed switch has no previous unit attached.
Reload Money and check the unit before submitting an older draft.

**Workspace migration 0014.** Merge does not migrate existing workspaces or deploy a Worker.
For a separately authorized rollout, take a restorable backup and coordinate a short Money
maintenance window: apply 0014 to each existing workspace before enabling the matching Worker.
An earlier Worker cannot write monthly targets on a migrated workspace because it does not
supply their currency. A new Worker on the old schema refuses full settings saves and guarded
Money operations. Scheduled briefing refreshes do not apply workspace migrations.

The migration adds schema and indexes; it does not rewrite amounts, infer old units, or backfill.
Consistent historical records with a recorded currency continue to work. Contradictory labels
or untraceable contributions block derived Money totals and new financial changes. An old
monthly target without a recorded currency stays unknown: writes are refused, and summaries,
forecasts and goal estimates cannot use that target. Reads for other months can still work.
Existing transaction CSV export retains the original row units. Review unresolved rows read-only
in the backup; no automatic cleanup or repair is performed. Unrelated settings remain editable
when they preserve the original unit and any unverified savings amount. The admin config import checks for an existing currency conflict before
importing briefing rows; the settings write checks again. A new conflict during an import
refuses the settings write, not an already completed import of unrelated briefing records.

---

## 7. Security and Privacy Model

* **Credential separation:** Google OAuth client secrets and encrypted user refresh tokens stay strictly inside the Cloudflare Worker (`APP_KEY` AES-GCM encryption). GitHub Actions runners request short-lived Google access tokens via `POST /api/job/google-token` using their per-user `BRIEFING_JOB_KEY`.
* **Runner secrets stay with the user:** GitHub, Jira, and runner Gemini keys live in each user's own GitHub Actions repository secrets and are never stored in the web app database.
* **Jira host pinning:** The runner sends Jira API tokens only to hosts explicitly pinned in the repository's `JIRA_SITE` or `JIRA_SITES_JSON` secret.
* **Quiet public logs:** Because free GitHub Actions runners run on public repositories, `jobs/refresh.py` prints only allowlisted counts, stages, and error categories by default. Debug mode is opt-in for a single run only.
* **Prompt injection defense:** Raw messages and meeting text are treated as untrusted data. Strict JSON schema validation prevents model output from calling external APIs, changing settings, or closing code-tracked structured tasks.

---

## 8. Known Limits and Future Roadmap

* **Current limits:**
  * Google Chat API reads messages by creation time; edits to messages older than the previous sync are not detected.
  * Adding a new Chat Space requires running a backfill to pull historical messages before the current sync cursor.
  * Jira issue comments and GitHub PR review body threads (beyond review state/requested reviewers) are not yet ingested.
* **Deferred until dedicated hosting:**
  * Near-real-time GitHub/Jira webhook sync (beyond scheduled refreshes).
  * Write-back actions (commenting on Jira/GitHub or replying to emails/calendar invites directly from Work Briefing).
