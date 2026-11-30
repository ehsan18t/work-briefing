# System Architecture & Technical Design

This document describes the engineering design behind **Work Briefing**, specifically how it solves daily task tracking across Google Workspace with **zero LLM API fees**, **stateless fresh chats**, and **strict protection against duplicates or dropped work**.

---

## 1. Core Design Philosophy: "Full 30-Day State IN, Patch-Only OUT"

Naive AI task trackers fail in two predictable ways:
1. **Re-feeding 30 days of raw emails/chats daily** burns massive tokens and causes the LLM to re-extract the same task under slightly different wording every day.
2. **Asking an LLM to rewrite the full task database every day** eventually triggers output truncation or silent task deletion.

Work Briefing separates **deterministic collection & storage (local Python + SQLite)** from **semantic reasoning & prioritization (fresh AI chat)**:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                         LOCAL MACHINE (Python)                          │
│                                                                         │
│  Google APIs ──► Connectors (QuotaPacer + Backoff) ──► SQLite DB        │
│   Gmail            - Ingest raw items ONCE by ID        - raw_items     │
│   Calendar         - Fetch parent thread context        - tasks (T-###) │
│   Chat             - Export Docs as Markdown            - transcripts   │
│   Drive / Docs     - Auto-skip empty/silent calls       - patch_logs    │
│                                                            │            │
│                                                            ▼            │
│  exports/<batch>.txt ◄── YAML Bundle Builder ◄─────────────┘            │
│   [Fixed Prompt] + [Active Tasks] + [30d Completed] + [NEW Raw Delta]   │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │  Copy-Paste into a BRAND-NEW AI Chat
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                         STATELESS AI CHAT                               │
│  1. Reads 30-day Task Registry + Today's New Items                      │
│  2. Merges/Updates/Reopens tasks instead of duplicating                 │
│  3. Outputs: (Part 1) Daily Briefing  +  (Part 2) Small `patch.yaml`    │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │  Copy `patch.yaml` back to CLI
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    STRICT PATCHER (`core/patcher.py`)                   │
│  1. Validates schema & existing Task IDs (rejects hallucinated IDs)     │
│  2. Blocks duplicate source_key reuse on new tasks                      │
│  3. Enforces 100% coverage of every exported source_key                 │
│  4. Creates SQLite backup -> Atomically updates tasks & marks processed │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Three-Layer Safe Deduplication (Zero Lost Information)

Deduplication is split cleanly by responsibility so legitimate follow-ups are never confused with duplicates:

1. **Layer 1: Immutable Platform ID Deduplication (In Code, 100% Deterministic):**
   * Every Google item is keyed by its permanent ID (`gmail:<id>`, `chat:<message_name>`, `calendar:<cal_id>:<event_id>`, `transcript:<file_id>`).
   * Code **never** deduplicates by message text similarity. If your manager sends *"Did you finish the report?"* on Monday and sends the exact same text on Wednesday, those have distinct Message IDs, so the second message is an **escalation**, not a duplicate, and passes through.
   * An already-processed item is only re-queued (`processed = 0`) if its `modified_token` changes (e.g., a rescheduled or cancelled Calendar event). Chat messages are fetched by creation time, so an edit to an older message is not seen.
2. **Layer 2: Explicit User-Controlled Noise Filtering (In Code):**
   * Automated clutter is filtered strictly by rules you control in `config.yaml` (`gmail.ignored_senders`, `gmail.exclude_query`, `chat.channels`, `drive_transcripts.exclude_title_keywords`).
3. **Layer 3: Semantic Merging with Evidence Trails (By AI, Audited by Code & You):**
   * The AI checks both `active_tasks` and `completed_last_30_days` before creating a task.
   * Cross-channel mentions (e.g., Gmail + Chat + Meeting) are merged onto one canonical `T-###` task by appending to its `sources` list.
   * Re-emerged work on a finished task **reopens** the original Task ID (`status: open`) rather than creating a duplicate.
   * **100% Coverage Guard:** Every `source_key` in `new_items` must appear in `add_tasks`, `update_tasks`, `complete_tasks`, or `audit_ignored`. If the AI overlooks even one message, `patcher.py` blocks the commit and lists the exact omitted IDs.
   * **No Hard Deletes:** Tasks are never deleted, only transitioned (`open` → `in_progress` / `waiting` / `suggested_done` → `completed` / `cancelled`). Completed tasks age out of the prompt after 30 days while remaining archived permanently in SQLite.

---

## 3. Two-Stage Meeting Transcript Pipeline ("Extract Once, Reuse Forever")

Full meeting transcripts are large and expensive to re-read every day. Work Briefing handles Google Meet Docs in two stages:

1. **Multi-Tab Markdown Ingestion (`connectors/drive.py`):**
   * Uses the Google Docs API (`includeTabsContent=True`) so modern *Notes by Gemini* Docs with separate **Notes** and **Transcript** tabs are exported in full. Single-tab Docs fall back to Drive's native `text/markdown` export.
   * **Empty / Unsupported-Language Auto-Skip:** Strips standard Google Meet/Gemini boilerplate and measures substantive text. Silent, aborted (e.g., 12-second), or untranscribed unsupported-language calls are saved as `auto_skipped` with an explicit reason so you aren't pestered, while preserving the raw Markdown in SQLite for manual override (`export-transcript --file-id <id>`).
   * Calendar-linked Docs returning HTTP `403`/`404` (deleted or unshared) are logged calmly with their meeting name rather than failing the sync.
2. **One-Time Extraction & Caching:**
   * Pending transcripts are extracted once into a compact structured YAML (`decisions`, `my_action_items` with verbatim quotes, `waiting_on_others`, `open_questions`) and cached in SQLite keyed by `(file_id, modified_time)`.
   * Future briefings bundle only the compact extracted tasks, never the full transcript again unless the Doc's `modifiedTime` changes.

---

## 4. Thread Context Preservation

In Google Chat and Gmail, a brief reply (*"Please finish this by 5 PM"*) inside an older thread is meaningless in isolation.
* All ingested messages are retained in `raw_items` indexed by `(source_type, thread_id, item_timestamp)`.
* If a Chat reply arrives in a thread older than your local DB, `connectors/chat.py` fetches the thread's starter message once and stores it as `processed = 1` (read-only context).
* During export, `prior_context_readonly` attaches the thread starter and recent prior messages above `new_messages` without giving them `source_key` tags, so the AI gets full context without mistaking historical messages for new work.

Events on the briefing day are repeated in `todays_schedule_readonly`, because a calendar event is queued only once, when it is first seen or changes.

Timestamps are stored in UTC. Briefing dates, message times and `--from-date` / `--to-date` use `user.timezone`.

---

## 5. SQLite Data Model (`core/db.py`)

| Table | Purpose |
| :--- | :--- |
| `tasks` | Canonical task registry (`T-001`, `T-002`, ...) with status, priority, due date, requester, timestamped notes, outcome, and linked `sources_json`. |
| `raw_items` | Immutable-ID store for Gmail, Calendar, Chat, GitHub, and Jira items with `modified_token`, `processed` flag, `queued` (relevant to you, so `reset-tasks` may requeue it), `exported_batch_id`, and thread metadata. |
| `transcripts` | Cached Google Docs Markdown, `modified_time`, one-time `extracted_yaml`, lifecycle `status` (`pending_extraction` → `extracted` → `bundled`, or `auto_skipped` / `skipped`), and `skip_reason`. |
| `sync_state` | Key-value store for incremental sync watermarks (`last_sync_*`), `next_task_seq`, and `latest_batch_id`. |
| `patch_logs` | Immutable audit trail of every applied `patch.yaml`, summary counts, and path to the pre-apply SQLite backup used by `undo`. |

---

## 6. Google Workspace Quota Strategy (`connectors/rate_limit.py`)

All connectors share a rolling 62-second `QuotaPacer` and truncated exponential backoff (`429`, `403` rate/quota errors, `5xx`):

* **Gmail (6,000 units/min/user; `messages.get full` = 60u; `threads.get full` = 120u):**
  * Default budget: `4,500 units/min`.
  * Pushes `ignored_senders` server-side into `q` (`0` units).
  * Skips message IDs already in SQLite (`0` units; makes backfills 100% resumable).
  * Switches automatically to `threads.get` (120u flat) whenever a thread has 3+ uncached messages.
* **Google Docs (300 reads/min/user):** Paced at `240/min`, skipped if `modifiedTime` unchanged.
* **Google Chat (3,000 reads/min/project):** Paced at `600/min`; skips dormant spaces via `lastActiveTime`.
* **Google Calendar (600 req/min/user):** Paced at `400/min` (250 events/page).

---

## 7. GitHub and Jira Ground Truth (`core/ground_truth.py`)

Every synced PR and issue is stored. Only those relevant to you are queued for the briefing. Finished items found by the first sync are stored without being queued, unless an active task refers to them.

References in active tasks are graded, and the bundle lists them with their live state under `ground_truth_for_active_tasks`:

| Match | Where it was found | What it can do |
| :--- | :--- | :--- |
| `exact` | Task title (URL, `owner/repo#N`, Jira key) or a `github:` / `jira:` source | Complete a task |
| `mentioned` | Task notes or the source message | Inform the AI |
| `ambiguous` | Bare `#N`, which may exist in several repos | Inform the AI |

After a sync, local code acts only when every exact reference is resolved:

* `pr_review`: completed when each PR is merged, closed, or approved by you.
* `qa`: completed when each issue is `Done`.
* `requirement` and `action`: moved to `suggested_done` when each PR is merged and each issue is `Done`.

A source that failed to sync fully closes nothing. A task reopened after an automatic change is not changed automatically again. A backup is taken first, and `undo` restores it.

---

## 8. Future Scaling Roadmap

Because collection, storage, patching, and prompts are cleanly decoupled, this codebase scales naturally into:
1. **Local Web Dashboard (FastAPI / Streamlit):** Browse `tasks`, click to confirm `suggested_done`, inspect `auto_skipped` transcripts, and trigger `daily` from a browser.
2. **Scheduled Briefings:** Run `python app.py auto` from Windows Task Scheduler or `cron`.
3. **Additional Connectors:** Drop new modules into `connectors/` (e.g., Linear, Slack) calling `db.upsert_raw_item(...)`, call them from `run_all_syncs`, add a section in `build_daily_bundle_yaml` (an unknown `source_type` raises an error), and describe it in `core/prompts.py`. Patch validation and the coverage guard need no changes.
