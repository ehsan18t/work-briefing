# Work Briefing

Work Briefing is a personal command center for work and daily life. It collects activity from **Google Chat**, **Gmail**, **Google Calendar**, **Google Meet Docs (Drive/Docs)**, **GitHub**, and **Jira**, extracts actionable tasks and commitments with AI, tracks structured items (PRs, Jira tickets, calendar invites) directly from live APIs, and surfaces everything in a web app, an **MCP server** for AI assistants, and a **Telegram bot** with voice/text capture and live reminders.

The AI extracts facts from messages and meetings. Deterministic code owns task identity, live state, ranking, checklists, recurrence, and notifications.

---

## How It Works

Work Briefing can run in two modes:

1. **Hosted mode (recommended, free tier):**
   * **Cloudflare Workers** hosts the web app, REST API, Google OAuth token broker, MCP server (`/mcp`), Telegram bot webhook, and a 1-minute Cron Trigger (for meeting reminders, 5-minute live calendar sync, daily digests, and scheduled morning refreshes).
   * **Turso** stores one control database (`wb-control`) plus one isolated SQLite workspace database per user (`wb-u-xxxxxxxx`).
   * **GitHub Actions** runs the Python collector and AI extraction pipeline inside each user's own runner repository (the main repo for the owner, or a fork for other users).
2. **Local CLI mode:**
   * Runs the same Python collector and extraction engine locally with `app.py`, writing to a local `workspace.db` and `briefings/LATEST.md`.

---

## Key Features

### Daily Focus, Tasks, and Personal Life
* **Unified Today View:** Organizes work into clear sections (**Focus**, **Personal**, **Direct asks**, **PR reviews**, **Jira & my PRs**, **Later & stale**, **Waiting & FYI**) with upcoming meetings in an Agenda panel.
* **Work and Personal Scopes:** Keep personal errands, shopping/medicine lists, and daily reminders alongside work tasks. When screen-sharing, choose **Work only**. Today, All tasks, search, and task details then show only tasks marked as work, including their current notes and checklists. Personal and mixed views (including Agenda, Context, Money, Settings, source evidence and history) stay hidden across navigation and reload until you choose **Exit work only**. This is a display preference in this browser, not an access restriction or a change to stored data.
* **Checklists and Pinned Lists (`P-xxx`):** Add interactive markdown checklists to any task or standalone personal list, with progress counts (`3/5`) and one-click ticking.
* **Recurrence:** Repeat tasks and reminders on `daily`, `weekdays`, `weekly`, or `monthly` schedules. Completing a recurring task advances its date and resets its checklist.
* **Priorities and Planning:** Set `urgent`, `high`, `medium`, or `low` priority overrides, plan dates, bulk-reschedule lower-priority tasks, and inspect tasks in place without losing your scroll position.
* **Command Palette and Themes:** Press `Ctrl+K` (or `Cmd+K`) to search tasks, lists, or meeting context, or switch between light, dark, and system themes.

### Project-Centric Workspace Connectors
* **Project Bindings:** Define projects in **Settings -> Projects** and bind each project's Google Chat spaces/groups, GitHub repositories, and Jira Cloud site (supporting multiple separate Jira Cloud sites).
* **Google Chat:** Reads Spaces, Group Chats, and DMs by thread, pulling parent context when older threads wake up.
* **Gmail:** Incremental history sync with ignored-sender filtering, HTML cleanup, quote stripping, and `threads.get` batching.
* **Google Calendar:** Syncs upcoming, modified, rescheduled, and cancelled meetings, plus attached Google Docs.
* **Google Meet Notes and Transcripts:** Exports multi-tab Google Docs (*Notes* and *Transcript* tabs) as Markdown, caches extracted facts once, skips empty or brief calls automatically, and re-checks meetings for up to 3 days to catch late-shared or multi-attachment transcripts.
* **GitHub and Jira:** Tracks assigned Jira issues, PR review requests (distinguishing follow-up reviews from first-time reviews), and your open PRs with live open/closed state.

### Context and Memory
* **Meeting Memory and Commitments:** Tracks what you promised to do, who is waiting on you, who you are waiting on, and key decisions from past meetings.
* **Instant Topic Lookup:** Ask for context on any person, project, or topic in the web app (`Ctrl+K`), in Telegram (`/context <topic>`), or via MCP (`get_context`, `search_meetings`).

### Live Telegram Bot and Proactive Alerts
* **Meeting Alerts That Never Miss:** Checked every minute via Cloudflare Cron. Fires configurable reminders (default: **10 minutes** and **1 minute** before start), even during quiet hours or outside work hours, with relevant open tasks and promises attached to the first alert.
* **Zero False Positives on Reschedules:** Syncs Google Calendar live every 5 minutes directly from the Worker and re-verifies each meeting live right before an alert fires. Rescheduled, cancelled, or newly added meetings trigger an instant Telegram update instead of a stale reminder.
* **Daily Digests and Custom Reminders (`R-xxx`):** Configurable morning digest, midday urgent/overdue nudge, end-of-day check-in (with one-tap rollover to tomorrow), and one-off or recurring timed reminders with snooze buttons.
* **Telegram AI capture:** By default, plain text, voice notes, and photos go to Gemini Flash Lite and can use quota. Turn this off in **Settings → Telegram AI & Money alerts → Auto-parse plain Telegram messages**. With either setting, use `/ai <message>` or `/smart <message>` for one request, or send the command alone for a five-minute window for your next message. `/cancel` clears only that window, not Auto-AI.

### MCP Server for AI Assistants
* Exposes **26 MCP tools** at `https://<your-worker>/mcp` authenticated with a per-user `Authorization: Bearer <key>` header. Works with any MCP client that supports custom HTTP headers.

---

## Documentation Guide

Choose the guide that matches what you want to do:

| Guide | Who it is for | What it covers |
| :--- | :--- | :--- |
| **[Architecture & Specification](docs/ARCHITECTURE.md)** | Developers & power users | Full system design, data model, extraction/ranking rules, live calendar sync, Telegram pipeline, MCP tools, and security model. |
| **[Google Cloud & OAuth Setup](docs/GOOGLE_SETUP.md)** | Everyone (hosted & local) | Step-by-step Google Cloud Console setup: enabling the 5 Workspace APIs, Google Chat configuration stub, OAuth consent screen, and creating Web or Desktop OAuth clients. |
| **[Self-Hosting & Deployment Setup](docs/CREDENTIALS_SETUP.md)** | Instance owners | End-to-end setup for Cloudflare Workers, Turso databases, Worker secrets, Google Web OAuth, and deploying your own hosted instance. |
| **[User & GitHub Actions Runner Setup](docs/RUNNER_SETUP.md)** | Hosted users | Signing in, connecting Google, configuring Projects, adding GitHub Actions secrets (including multi-site Jira), connecting the runner repository, and troubleshooting refreshes. |
| **[Telegram Bot & MCP Setup](docs/TELEGRAM_AND_MCP.md)** | Hosted users & owners | Creating a bot with `@BotFather`, registering the webhook, linking your chat ID, configuring notifications, using text/voice capture, and connecting MCP clients. |
| **[Manual AI Backlog Processing](docs/MANUAL_AI.md)** | Hosted owners | Processing waiting extraction chunks with a local AI assistant if the Gemini API is down or out of quota. |
| **[Decision Log](docs/DECISIONS.md)** | Maintainers | Deliberate architectural trade-offs and why they were chosen. |

Historical build notes are kept in [docs/CLOUD_IMPLEMENTATION_PLAN.md](docs/CLOUD_IMPLEMENTATION_PLAN.md), [docs/PLAN.md](docs/PLAN.md), and [docs/REVIEW_FINDINGS.md](docs/REVIEW_FINDINGS.md).

---

## Quick Start

### Option A: Hosted Setup (Recommended)
1. **Deploy the hosted app (owner, one-time):** Follow **[Self-Hosting & Deployment Setup](docs/CREDENTIALS_SETUP.md)** and **[Google Cloud & OAuth Setup](docs/GOOGLE_SETUP.md)**.
2. **Connect your runner and sources:** Follow **[User & GitHub Actions Runner Setup](docs/RUNNER_SETUP.md)** to fork or use the repo, add repository secrets, and run your first backfill.
3. **Turn on Telegram and MCP (optional):** Follow **[Telegram Bot & MCP Setup](docs/TELEGRAM_AND_MCP.md)**.

### Option B: Local CLI Only
1. Install Python dependencies:
   ```bash
   python -m venv .venv
   # Windows (PowerShell): .venv\Scripts\Activate.ps1
   # macOS/Linux: source .venv/bin/activate
   pip install -r requirements.txt
   ```
2. Follow **[Google Cloud & OAuth Setup](docs/GOOGLE_SETUP.md)** (Desktop app section) and place `credentials.json` in the project root.
3. Copy `config.example.yaml` to `config.yaml` and `.env.example` to `.env`, then fill in your profile, sources, and API keys (`GEMINI_API_KEY`, plus optional `GITHUB_TOKEN` and `JIRA_API_TOKEN`).
4. Run an initial 30-day backfill and process it:
   ```bash
   python app.py backfill --days 30
   python app.py auto --no-sync
   ```
5. For daily runs:
   ```bash
   python app.py auto
   ```
   Without a Gemini API key, use `python app.py daily` to run via clipboard with any AI chat.

---

## Local CLI Commands

| Command | Description |
| :--- | :--- |
| `python app.py auto` | Syncs all sources, extracts new items with AI, reviews open asks, and writes `briefings/LATEST.md`. Flags: `--profile`, `--dry-run`, `--no-sync`, `--skip-transcripts`, `--max-transcripts`, `--from-date`, `--to-date`. |
| `python app.py page` | Reads manual edits from `briefings/LATEST.md`, syncs structured sources, and rebuilds the page without AI. |
| `python app.py daily` | Clipboard workflow version of `auto` (no API key needed). |
| `python app.py backfill --days 30` | Pulls historical Workspace, GitHub, and Jira data into SQLite. |
| `python app.py status` | Shows counts of open tasks, pending raw items, and unprocessed transcripts. |
| `python app.py close <ID>` | Marks tasks done, or drops them with `--cancel`. |
| `python app.py undo` | Reverts the last database change and re-renders the page. |
| `python app.py list-spaces --live` | Lists Google Chat spaces and their configured roles. |
| `python app.py reset-tasks` | Clears extracted tasks and notes so the next run rebuilds them from stored raw data. |

---

## Development & Verification Commands

| Area | Files | Checks |
| :--- | :--- | :--- |
| Worker, web UI, shared logic | `worker/`, `web/`, `shared/`, `wrangler.jsonc` | `npm run check`, `npm run typecheck`, `npm test`, `npm run build` |
| Python engine & hosted runner | `core/`, `connectors/`, `jobs/`, `tests/` | `python -m unittest discover -s tests` |
| Database migrations | `migrations/`, `jobs/admin.py` | `python -m jobs.admin migrate` |

---

## Project Layout

```text
work-briefing/
├── README.md
├── .env.example                 # Template for local and deployment credentials
├── config.example.yaml          # Template for local CLI config.yaml
├── wrangler.jsonc               # Cloudflare Worker configuration and cron trigger
├── package.json                 # Web UI and Worker scripts
├── requirements.txt             # Python collector and engine dependencies
├── app.py                       # Local CLI entry point
├── schema/
│   └── settings.json            # Shared settings schema and defaults (Web + Worker + Python)
├── migrations/
│   ├── control/                 # Turso control database migrations
│   └── workspace/               # Per-user Turso workspace database migrations
├── web/                         # React + Mantine + TanStack Router/Query frontend
│   └── src/
│       ├── pages/               # Today, All tasks, Settings, Run details
│       └── components/          # TaskDrawer, ContextDrawer, CommandPalette, PersonalNotes, ThemeToggle
├── worker/                      # Cloudflare Worker backend
│   ├── src/
│   │   ├── index.ts             # HTTP router and 1-minute Cron Trigger handler
│   │   ├── api.ts               # Authenticated web REST API
│   │   ├── auth.ts              # Google OAuth sign-in, sessions, and CSRF protection
│   │   ├── google.ts            # Encrypted Google token storage and short-lived token broker
│   │   ├── calendar_sync.ts     # 5-minute live Google Calendar sync and pre-alert verification
│   │   ├── notify.ts            # 1-minute meeting alerts, custom reminders, and daily digests
│   │   ├── telegram.ts          # Telegram webhook, inline buttons, and Gemini 3.5 Flash Lite capture
│   │   ├── mcp.ts               # MCP JSON-RPC endpoint (26 tools)
│   │   ├── tasks.ts             # Tasks, checklists, recurrence, bulk reschedule, trigram search
│   │   ├── personal_notes.ts    # Pinned personal lists and notes (P-xxx)
│   │   ├── reminders.ts         # One-off and recurring timed reminders (R-xxx)
│   │   ├── context.ts           # Topic/person context and meeting memory search
│   │   └── ranking.ts           # Deterministic priority ranking (mirrors core/ranking.py)
│   └── test/                    # Node test suite for Worker modules
├── shared/                      # Shared TypeScript types, checklist parser, settings validator
├── jobs/                        # Hosted GitHub Actions runner and Turso admin tools
│   ├── refresh.py               # Runner entry point (snapshot, sync, extract, conditional write-back)
│   ├── admin.py                 # Owner CLI for Turso migrations, provisioning, and tokens
│   └── manual.py                # Manual AI backlog processing helper
├── core/                        # Python briefing engine (extraction, review, ranking, transcripts)
├── connectors/                  # Gmail, Calendar, Chat, Drive/Docs, GitHub, Jira connectors
├── tests/                       # Python unit and hosted integration tests
└── docs/                        # Setup guides, architecture spec, and decision log
```
