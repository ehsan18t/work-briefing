# Work Briefing: Google Workspace Daily Briefing & Task Memory Engine

A local-first Python CLI that collects your workplace activity across **Google Chat**, **Gmail**, **Google Calendar**, **Google Meet Docs (Drive/Docs)**, **GitHub**, and **Jira** into a local SQLite database, lets an AI extract facts from messages and meetings, and writes a priority-first briefing page from the database. PRs, tickets and invites are tracked by code from their APIs, without AI.

Built so you never drop a task, never pay high LLM API token bills, and never suffer from duplicate task bloat across stateless daily chats.

---

## Hosted demo

A free-tier hosted version runs the same engine with the laptop off: a website and MCP endpoint on Cloudflare Workers, data in Turso, and refreshes on GitHub Actions in each user's own runner repository.

* **[Runner setup (`docs/RUNNER_SETUP.md`)](docs/RUNNER_SETUP.md)**: fork, add secrets, connect the repository, refresh.
* **[Cloud plan (`docs/CLOUD_IMPLEMENTATION_PLAN.md`)](docs/CLOUD_IMPLEMENTATION_PLAN.md)**: design, status and what still needs checking.
* **[Decision log (`docs/DECISIONS.md`)](docs/DECISIONS.md)**: what was chosen on purpose and why, and the open findings. Check it before reporting something as a bug.
* **[Processing the AI backlog by hand (`docs/MANUAL_AI.md`)](docs/MANUAL_AI.md)**: when the Gemini model is unavailable, process waiting items with an assistant such as Gemini CLI.

| Part | Where | Checks |
| --- | --- | --- |
| Worker and web app | `worker/`, `web/`, `shared/`, `wrangler.jsonc` | `npm run check`, `npm run typecheck`, `npm test`, `npm run build` |
| Refresh job | `jobs/refresh.py`, `.github/workflows/refresh.yml` | `python -m unittest discover -s tests` |
| Databases | `migrations/`, `python -m jobs.admin migrate` | Applied by the owner, never by forks |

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
* **GitHub and Jira, Live:** Tickets, review requests, your PRs that need work and unanswered invites open and close by their real state.
* **Priority by Facts:** The AI never chooses a priority. Code ranks from due dates (with the quoted words that state them), who is waiting, impact and live state, and prints the reason on each line.
* **Feedback on the Page:** Tick = done, delete the line = drop, edit the title or date to change it.
* **Nothing Dropped Silently:** Every message sent to the AI must be accounted for in its reply, or it stays pending. Every change is preceded by a backup and reversible with `undo`.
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
2. Copy `config.example.yaml` to `config.yaml` (git ignores it, so your details stay local), then edit it with your `user.name`, `user.aliases`, `user.email`, `user.timezone`, your Chat spaces under `chat.channels`, and any ignored email senders or Drive folder/keyword rules.
3. For GitHub and Jira, fill in the `github` and `jira` sections and set `GITHUB_TOKEN` and `JIRA_API_TOKEN` in `.env`. A blank or disabled section is skipped.

### 3. Initial 30-Day Backfill (One-Time)
Pull your last 30 days of Workspace data into SQLite:
```bash
python app.py backfill --days 30
```
Then run `python app.py auto --no-sync`. It splits the history into chronological chunks so no single prompt is overloaded.

---

## Everyday Workflow

```bash
python app.py auto
```

It reads the edits you made on the page, syncs every source, shows the planned requests against the model's daily limit, extracts new items, and rewrites `briefings/LATEST.md`. Use `--profile real` for one run on another model profile, and `--dry-run` to sync and see the plan without LLM requests or task changes.

Without an API key, `python app.py daily` does the same through the clipboard and any AI chat.

---

## CLI Command Reference

| Command | Description |
| :--- | :--- |
| `auto` | Full run. `--profile`, `--dry-run`, `--no-sync`, `--skip-transcripts`, `--max-transcripts`, `--from-date`, `--to-date`. |
| `page` | Reads page edits, syncs, and rebuilds the page without AI. `--no-sync` skips the sync. |
| `daily` | Clipboard version of `auto`. |
| `export`, `apply` | One chunk to the clipboard, and its JSON reply back. `apply --salvage` keeps the valid part of a faulty reply. |
| `close` | Completes tasks by ID, or drops them with `--cancel`. |
| `undo` | Reverts the last change: an AI reply, a sync, page edits, `close` or `reset-tasks`. |
| `list-spaces` | Chat Spaces and their configured role. `--live` asks Google Chat. |
| `backfill` | Pulls the past `--days 30`, including the history of a newly added Space. |
| `reset-tasks` | Clears tasks and notes so the next run rebuilds them from stored data. |
| `export-transcript`, `apply-transcript`, `skip-transcript`, `recheck-transcripts` | Manual transcript handling. |
| `status` | Counts of tasks, pending items and transcripts. |

Run the tests with `python -m unittest discover -s tests`.

---

## Project Layout

```text
work-briefing/
├── README.md
├── docs/
│   ├── ARCHITECTURE.md       # System design, deduplication & quota architecture
│   └── GOOGLE_SETUP.md       # Google Cloud & OAuth 2.0 setup guide
├── config.example.yaml       # Template for your local config.yaml (profile, filters, quotas)
├── requirements.txt
├── app.py                    # Unified CLI (`daily`, `export`, `apply`, etc.)
├── core/
│   ├── db.py                 # SQLite schema, migrations, backups
│   ├── models.py             # Models, profiles, pacing, daily request count
│   ├── llm.py                # Gemini and OpenAI-compatible calls
│   ├── groups.py             # Context groups and token-based chunks
│   ├── prompts.py            # Rules and reply schema for the AI
│   ├── extract.py            # Prompt data, reply validation, applying facts
│   ├── transcripts.py        # One-time meeting extraction
│   ├── structured.py         # Tickets, reviews, PRs and invites from live state
│   ├── ranking.py            # Priority tiers and their reasons
│   ├── page.py               # Briefing page and reading your edits
│   └── localtime.py          # Conversions to and from user.timezone
├── tests/
└── connectors/
    ├── auth.py               # OAuth 2.0 login & automatic token refresh
    ├── rate_limit.py         # Shared QuotaPacer & exponential backoff retry
    ├── gmail.py              # Quota-aware Gmail sync + reply stripping + thread batching
    ├── calendar.py           # Event sync + reschedule/cancel detection + Doc links
    ├── chat.py               # Spaces/DMs/Groups + automatic parent thread context
    ├── github.py             # Pull requests and your review state
    ├── jira.py               # Jira Cloud issues and their descriptions
    └── drive.py              # Multi-tab Docs Markdown export + empty-call auto-skip
```
