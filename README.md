# Work Briefing: Google Workspace Daily Briefing & Task Memory Engine

A local-first Python CLI that collects your workplace activity across **Google Chat**, **Gmail**, **Google Calendar**, **Google Meet Docs (Drive/Docs)**, **GitHub**, and **Jira** into a local SQLite database, packages a compact YAML briefing bundle for any fresh AI chat (or the configured LLM with `auto`), and applies strictly validated state patches back to your local task memory.

Built so you never drop a task, never pay high LLM API token bills, and never suffer from duplicate task bloat across stateless daily chats.

---

## Documentation

* **[Architecture & Design (`docs/ARCHITECTURE.md`)](docs/ARCHITECTURE.md)**: How the stateless fresh-chat loop, 3-layer deduplication, 100% source coverage guard, two-stage transcript cache, and API quota pacing work.
* **[Google Cloud & OAuth Setup (`docs/GOOGLE_SETUP.md`)](docs/GOOGLE_SETUP.md)**: Step-by-step guide to creating your GCP project, enabling the 5 Workspace APIs, and configuring `credentials.json`.

---

## Key Capabilities

* **Unified Google Workspace Collector:**
  * **Google Chat:** Spaces, Group Chats, and DMs, grouped by thread with automatic root-message parent context when older threads wake up.
  * **Gmail:** Incremental sync with server-side ignored-sender filtering, HTML cleanup, reply-quote stripping, SQLite ID caching, and `threads.get` batching.
  * **Google Calendar:** Upcoming + modified/cancelled/rescheduled events with explicit change hints and automatic attached Google Doc discovery.
  * **Google Meet Notes & Transcripts:** Multi-tab Google Docs Markdown export (*Notes* + *Transcript* tabs), one-time extraction cache ("extract once, reuse forever"), and automatic detection of empty, brief, or unsupported-language calls.
* **GitHub and Jira Ground Truth:** Pull requests and issues are synced with their live state. Tasks that name an exact PR or issue are completed or suggested done automatically, with the evidence recorded and `undo` available.
* **Stateless Fresh-Chat Memory:** Sends your full **active tasks** + compact **30-day completed task history** into every brand-new AI chat so the AI detects duplicates and reopens completed tasks when requirements change.
* **Zero Silent Data Loss:**
  * **Patch-Only Updates:** The AI only outputs changes (`patch.yaml`), never rewriting untouched tasks.
  * **100% Coverage Verification:** Every exported raw item must be referenced in `add_tasks`, `update_tasks`, `complete_tasks`, or `audit_ignored` before it is marked processed.
  * **Automatic Backups & Rollback:** Every `apply` creates a timestamped SQLite snapshot in `backups/` reversible via `python app.py undo`.
* **Built-In Quota Resilience:** Shared rolling-window `QuotaPacer` and exponential backoff retries across all Google APIs (tuned for post-May 2026 Gmail 6,000 units/min limits).

---

## Quick Start

### 1. Install Dependencies
```bash
python -m venv .venv
# Windows: .venv\Scripts\activate
# macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
```

### 2. Configure Google Workspace & Profile
1. Follow **[`docs/GOOGLE_SETUP.md`](docs/GOOGLE_SETUP.md)** to create and place `credentials.json` in the project root.
2. Edit `config.yaml` with your `user.name`, `user.aliases`, `user.email`, `user.timezone`, your Chat spaces under `chat.channels`, and any ignored email senders or Drive folder/keyword rules.
3. For GitHub and Jira, fill in the `github` and `jira` sections and set `GITHUB_TOKEN` and `JIRA_API_TOKEN` in `.env`. A blank or disabled section is skipped.

### 3. Initial 30-Day Backfill (One-Time)
Pull your last 30 days of Workspace data into SQLite:
```bash
python app.py backfill --days 30
```
Then run `python app.py auto --no-sync`. It splits the history into chronological chunks so no single prompt is overloaded.

---

## Everyday Workflow (1 Command)

Once seeded, your entire morning routine is a **single command**:

```bash
python app.py daily
```

What `daily` does interactively:
1. Syncs new Gmail, Calendar, Chat, Drive Meeting Docs, GitHub, and Jira, then completes the tasks they prove done.
2. If any new meeting transcripts exist, copies them to your clipboard one by one (`Enter` to save the AI's extracted YAML, `s` to skip, `q` to continue to briefing).
3. Copies your **Daily Briefing Bundle** (prompt + active tasks + 30-day completed history + today's new items) to your clipboard.
4. You open a **brand-new AI chat**, press `Ctrl+V`, read your briefing, copy the AI's `patch.yaml`, and press **`Enter`** in your terminal to preview and commit the update.

*(Prefer a non-interactive 2-step flow? Run `python app.py export`, paste to AI, copy `patch.yaml`, then run `python app.py apply`.)*

---

## CLI Command Reference

| Command | Description |
| :--- | :--- |
| `python app.py daily` | **Recommended.** Guided end-to-end daily workflow (sync → transcripts → export → dry-run preview → apply). Supports `--no-sync`, `--skip-transcripts`, `--from-date`, `--to-date`. |
| `python app.py auto` | Hands-free sync, transcript extraction, briefing and apply through the configured LLM. `--dry-run` changes no tasks. |
| `python app.py list-spaces` | Lists Chat Spaces and their configured role. `--live` queries Google Chat. |
| `python app.py close` | Completes tasks by ID, or all suggested ones with `--all-suggested`. `--cancel` cancels instead. |
| `python app.py reset-tasks` | Rebuilds tasks from stored data using the current projects and channels. |
| `python app.py export` | Syncs Workspace and exports a daily briefing prompt bundle to `exports/` and clipboard. Flags: `--no-sync`, `--no-copy`, `--from-date`, `--to-date`. |
| `python app.py apply` | Validates and applies `patch.yaml` from clipboard (or `--file`). Flags: `--dry-run`, `--allow-unaccounted`, `--force-dup`. |
| `python app.py export-transcript` | Exports the oldest pending meeting transcript (or `--file-id <id>`, including auto-skipped docs) to clipboard. |
| `python app.py apply-transcript` | Saves the AI's one-time transcript extraction YAML from clipboard (or `--file`) into SQLite. |
| `python app.py skip-transcript` | Permanently marks a pending transcript (`--file-id <id>` or oldest) as skipped. |
| `python app.py recheck-transcripts` | Locally re-evaluates pending transcripts against `exclude_title_keywords` and empty/unsupported-language detection. |
| `python app.py backfill` | Pulls the past `--days 30`. Also fetches the history of a newly added Chat Space. |
| `python app.py status` | Displays active/closed task counts, unprocessed raw counts, transcript status breakdown, and recent auto-skipped Docs. |
| `python app.py undo` | Restores `workspace.db` to the snapshot taken right before the most recent `apply`, `close`, `reset-tasks` or automatic completion. |

---

## Project Layout

```text
work-briefing/
├── README.md
├── docs/
│   ├── ARCHITECTURE.md       # System design, deduplication & quota architecture
│   └── GOOGLE_SETUP.md       # Google Cloud & OAuth 2.0 setup guide
├── config.yaml               # Profile, filters, transcript rules, quota budgets
├── requirements.txt
├── app.py                    # Unified CLI (`daily`, `export`, `apply`, etc.)
├── core/
│   ├── db.py                 # SQLite schema, migrations, backups, 30-day queries
│   ├── ground_truth.py       # Live PR/issue links and automatic task completion
│   ├── localtime.py          # Conversions to and from user.timezone
│   ├── patcher.py            # Strict YAML extractor, validator & atomic patch applier
│   └── prompts.py            # Standardized Daily Briefing & Transcript prompts
└── connectors/
    ├── auth.py               # OAuth 2.0 login & automatic token refresh
    ├── rate_limit.py         # Shared QuotaPacer & exponential backoff retry
    ├── gmail.py              # Quota-aware Gmail sync + reply stripping + thread batching
    ├── calendar.py           # Event sync + reschedule/cancel detection + Doc links
    ├── chat.py               # Spaces/DMs/Groups + automatic parent thread context
    ├── github.py             # Pull requests and your review state
    ├── jira.py               # Jira Cloud issues
    └── drive.py              # Multi-tab Docs Markdown export + empty-call auto-skip
```
