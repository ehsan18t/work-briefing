# Telegram Bot & MCP Setup Guide

Work Briefing gives you two fast ways to interact with your tasks, lists, reminders, and meeting memory without opening the web app:

1. **Telegram Bot:** Live 1-minute meeting alerts (with zero false positives on reschedules), daily digests, custom timed reminders, and natural-language text or voice note capture.
2. **MCP Server:** Direct access to 26 tools from any AI assistant that supports HTTP MCP with a `Bearer` token (such as Claude Desktop, Cursor, Antigravity, or Gemini CLI).

---

## Part 1: Telegram Bot Setup

### Step 1 (Instance Owner, One-Time): Create the Bot with `@BotFather`

1. Open Telegram and start a chat with **[@BotFather](https://t.me/BotFather)** (verified blue checkmark).
2. Send `/newbot`.
3. Follow the prompts:
   * Choose a display **name** (for example, `Work Briefing`).
   * Choose a **username** ending in `bot` (for example, `my_work_briefing_bot`).
4. `@BotFather` replies with your **HTTP API token** (looks like `123456789:ABCdef...`). Keep it private.

### Step 2 (Instance Owner, One-Time): Set Worker Secrets

Generate a random webhook secret (used to verify that incoming webhook POSTs genuinely come from Telegram):

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

Get a free Gemini API key from [Google AI Studio](https://aistudio.google.com/apikey) (used by the Worker with **`gemini-3.5-flash-lite`** to parse natural-language messages and voice notes).

Set all three secrets on your Cloudflare Worker:

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put GEMINI_API_KEY
```

Deploy the Worker (`npm run deploy`) if you have not already.

### Step 3 (Instance Owner, One-Time): Register the Webhook and Bot Commands

Run these two `curl` calls once (replace `<BOT_TOKEN>`, `<WEBHOOK_SECRET>`, and `<YOUR_WORKER_URL>`):

```bash
# 1. Point Telegram at your Cloudflare Worker webhook
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<YOUR_WORKER_URL>/api/telegram/webhook",
    "secret_token": "<WEBHOOK_SECRET>",
    "allowed_updates": ["message", "callback_query"]
  }'

# 2. Register the slash-command menu in Telegram
curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setMyCommands" \
  -H "Content-Type: application/json" \
  -d '{
    "commands": [
      { "command": "ai", "description": "Parse text or arm a 5-min window for a voice note" },
      { "command": "today", "description": "Today focus, meetings, and pinned lists" },
      { "command": "personal", "description": "Personal tasks and shopping/medicine lists" },
      { "command": "reminders", "description": "Upcoming timed reminders" },
      { "command": "done", "description": "Mark a task done, e.g. /done T-064" },
      { "command": "context", "description": "Search tasks, promises, and meetings on a topic" },
      { "command": "cancel", "description": "Clear the /ai or /smart window without changing Auto-AI" },
      { "command": "help", "description": "Show examples and commands" }
    ]
  }'
```

Both commands should return `{"ok":true,...}`.

### Step 4 (Each User): Link Your Telegram Account

Telegram linking uses a verified one-time link code in a **private 1-on-1 chat** (group chats are blocked to protect your private workspace data):

1. Open Work Briefing -> **Settings -> Notifications -> Telegram bot** and click **Generate link code**.
2. Either click **Open in Telegram** (and tap **Start**) or copy and send the `/start wbtg_...` command directly in a private chat with your bot.
3. Click **Check connection** in Work Briefing, then click **Send test message** to verify delivery.

---

## Using the Telegram Bot

### What You Receive Automatically
All notification settings live in **Settings -> Notifications** (and can also be changed by asking the bot or your MCP assistant):

* **Meeting reminders (default: 10 minutes and 1 minute before start):**
  * Checked every minute by the Cloudflare Worker.
  * **Always fire**, even during quiet hours or outside work hours, so late or early meetings are never missed.
  * The first alert optionally includes open tasks, promises, and recent decisions related to that meeting (**Include open tasks, promises, and recent decisions on the first alert**).
  * Re-verified live against Google Calendar right before sending so cancelled, declined, or moved meetings never trigger a false alert.
* **Live calendar change alerts:**
  * Every 5 minutes the Worker checks Google Calendar and notifies you immediately if an upcoming meeting is **rescheduled** (showing old vs. new time), **cancelled**, or **newly added** within the next 24 hours.
* **Daily digests and check-ins (respect Quiet hours):**
  * **Morning briefing digest** (default `09:00`): today's meetings, needs-attention tasks, personal priorities, and pinned lists.
  * **Midday urgent & overdue nudge** (default `14:00`, weekdays): overdue and urgent items still open.
  * **End-of-day check-in** (default `19:00`): remaining items with a one-tap **Roll normal tasks to tomorrow** button.
* **Custom timed reminders (`R-xxx`):**
  * Always fire at their scheduled time with inline **Done**, **+15m**, **+1h**, and **Tomorrow 9am** buttons.

### Automatic and on-demand AI capture

Auto-AI is **on by default**. Plain text, voice notes, and photos are sent to Gemini Flash Lite automatically and can use quota. Check the current setting with `/help`. To require explicit capture, turn off **Settings → Telegram AI & Money alerts → Auto-parse plain Telegram messages** and clear any pending window with `/cancel`.

With either setting, use `/ai` (aliases: `/ask`, `/voice`) for Gemini 3.5 Flash Lite or `/smart` for Gemini 3.8 Flash:
* **One-shot text:** Prefix your message with `/ai`:
  * `/ai Remind me today at 6pm to buy Napa and Vitamin D` -> creates a personal task with checklist items and a 6:00 PM reminder.
  * `/ai Add eye drops to my medicine list` -> appends to your matching pinned personal list (`P-xxx`), or creates one.
  * `/ai What medicines do I need to buy?` -> shows the unchecked items on your list.
  * `/ai What did I promise Alex?` -> searches your open tasks, commitments, and meeting memory.
  * `/ai Move my non-urgent tasks to tomorrow` -> runs a bulk reschedule while keeping urgent items on today.
  * `/ai Also send me a 5-minute meeting reminder` -> updates `notifications.meeting_minutes_before` to `[10, 5, 1]`.
* **Next message:** Send `/ai` or `/smart` alone to capture your next text, voice note (up to 2 MB), or photo within five minutes.

### Quick Slash Commands (No AI Quota Used)
* `/cancel` - Clear the pending `/ai` or `/smart` window without changing Auto-AI. If Auto-AI is on, the next plain message still goes to Gemini; if off, it does not.
* `/today` - Today's meetings, focus tasks, personal priorities, and pinned lists.
* `/personal` - All open personal tasks and checklists/lists.
* `/reminders` - Upcoming scheduled reminders.
* `/done T-064` - Marks task `T-064` completed (advancing its date if recurring).
* `/context <topic>` - Returns open tasks, promises, meeting decisions, and lists matching `<topic>`.
* `/help` - Shows examples and commands.

---

## Part 2: Connecting an AI Assistant via MCP

Work Briefing hosts a Streamable HTTP MCP server at `https://<your-worker-url>/mcp`.

### Step 1: Create Your MCP Key
1. Open Work Briefing -> **Settings -> Connections -> Bot (MCP)**.
2. Copy the **MCP URL** (`https://<your-worker-url>/mcp`).
3. Click **Create key** (shown once; store it safely).
   * You can click **Rotate key** or **Turn off** at any time to immediately revoke the previous key.

### Step 2: Configure Your MCP Client
Add a remote HTTP MCP server using the `Authorization: Bearer <your-key>` header (never put the key in the URL query string).

Example generic MCP JSON config (works in Cursor, Windsurf, Antigravity, Claude Code, Gemini CLI, and other MCP clients that support `url` + `headers`):

```json
{
  "mcpServers": {
    "work-briefing": {
      "url": "https://<your-worker-url>/mcp",
      "headers": {
        "Authorization": "Bearer <YOUR_BOT_KEY>"
      }
    }
  }
}
```

### Available MCP Tools (26)

| Group | Tool | What It Does |
| :--- | :--- | :--- |
| **Brief & Tasks** | `get_brief` | Returns today's ranked brief, upcoming meetings, waiting-on-others, FYI notes, and personal lists (`scope`: `all`, `work`, or `personal`). |
| | `search_tasks` | Fast trigram + fuzzy search across all historical tasks (supports `query`, `status`, `scope`, `priority`, `project`, `since`, `until`, `cursor`). |
| | `get_task` | Fetches full details, checklist, evidence, and history for one task ID. |
| | `add_task` | Adds a work or personal task with optional priority, due/planned date, checklist items, and recurrence (`daily`, `weekdays`, `weekly`, `monthly`). |
| | `edit_task` | Updates title, priority, dates, project, scope, recurrence, notes, or safely appends/toggles checklist items without overwriting existing notes. |
| | `complete_task` / `drop_task` / `reopen_task` | Marks a task completed (advancing recurring tasks), drops/cancels a task, or reopens a closed task. |
| | `bulk_reschedule` | Moves eligible today tasks (up to `max_priority`) to a target date while keeping higher-priority items untouched. |
| **Notes & Lists** | `dismiss_note` / `reopen_note` | Dismisses or reopens extracted FYI / info / learning / waiting notes (`F-`, `I-`, `L-`, `W-`). |
| | `list_personal_notes` | Lists or searches pinned personal lists and notes (`P-xxx`). |
| | `save_personal_note` | Creates a new personal list/note with optional checklist items and pinned flag. |
| | `edit_personal_note` | Renames, pins/unpins, appends notes, adds checklist items, or toggles checklist items on a `P-xxx` list. |
| | `delete_personal_note` | Deletes a personal list/note. |
| **Context & Memory** | `get_context` | Pulls open tasks, your promises, waiting-on-others, relevant meetings/decisions, and personal notes for a person, project, or topic. |
| | `search_meetings` | Searches past meeting summaries, decisions, action items, and transcripts by topic, attendee, or date range. |
| **Reminders & Alerts** | `list_reminders` | Lists upcoming scheduled reminders (`R-xxx`). |
| | `add_reminder` | Creates a timed one-off or recurring reminder (in local wall-clock time or ISO timestamp), optionally linked to a task. |
| | `snooze_reminder` | Pushes a reminder forward by `minutes` or to an exact `remind_at`. |
| | `complete_reminder` | Marks a reminder done (advances recurring reminders automatically). |
| | `delete_reminder` | Deletes a reminder. |
| | `get_notification_settings` | Reads current Telegram notification schedules, meeting offsets, and quiet hours. |
| | `update_notification_settings` | Updates meeting reminder offsets, `calendar_change_alerts`, digest times, weekday-only flags, or quiet hours. |
| **Refreshes** | `request_refresh` | Queues and dispatches a GitHub Actions workspace refresh immediately. |
| | `get_refresh_status` | Checks the state and per-source outcomes of the latest refresh run. |

### Paying one bill occurrence

For MCP `pay_bill` or REST `POST /api/money/bills/{id}/pay`, send the bill’s displayed `next_due_date` as `expected_due_date`. For a payment, also send a new `op_id` and retain it with the instruction. If the response is lost, retry with **the same date and key**: a completed payment returns its original `transaction_id` without paying the next cycle.

For `skip: true`, use the displayed date; a skip has no payment receipt or payment-key replay. A request for an already advanced date without a matching payment receipt returns `already_handled: true`, not a new payment. On `bill_changed`, reread the bill and its payment details before acting. Without a date or key, two successive calls can legitimately pay two different cycles.

#### Planned payments

Use `complete_planned_expense` or REST `POST /api/money/planned/{id}/pay`. Give each payment its own `op_id`. If its response is lost, retry the **same instruction and key**, not a fresh payment. A successful retry returns the original transaction and the current plan; it does not change a linked task or reminder again.

For a plan estimated at 100, `{"amount": 30, "partial": true}` leaves 70 open. A later final payment with no amount posts the remaining 70. A final payment of 60 instead closes the plan at an actual total of 90. Reaching the estimate closes the plan even with `partial: true`. Finalization handles linked tasks and reminders normally, including recurring occurrences; partial progress leaves them alone.

An older partial may already have zero remaining. Finalize it **without an amount** and without `partial: true`: the reply has `transaction_id: null` because no money was posted. Do not send a zero charge. Ordinary edits cannot set plan status or reduce an open partial’s estimate to/below what is already paid; use the dedicated payment or cancellation action.

### Reconciling an account balance

Use MCP `reconcile_account` or REST `POST /api/money/accounts/{id}/reconcile`. Send the actual balance you counted and a new `op_id`. Retry an uncertain response with the **same account, actual balance and key**. The reply gives the current account and the original adjustment (or `null` if the balance already matched). A retry does not offset later spending or income. If the original adjustment was edited or undone, check the ledger rather than submitting it again.

A `409 balance_changed` means this count did not post: another write changed the account before it committed. Check the current balance before retrying. Unkeyed calls remain available, but cannot distinguish a lost response from a new count after later activity. The website holds the key for the open Reconcile dialog: retry there or close and check the ledger.

### Ledger posting receipts and retries

For MCP `log_transaction` and REST `POST /api/money/transactions`, choose a fresh `op_id` **before** sending a purchase. Keep it with the original instruction. If the response is lost, send the **same instruction and key**. The saved `transaction.id` is the receipt; `deduped: true` identifies a replay. An optional `summary_status: "unavailable"` is not a failed posting. No summary was requested for a non-expense. Without a key chosen before sending, a lost reply is not safe to retry blindly. Check the ledger first.

MCP accepts 1–15 `items` per batch. Use an outer `op_id` and retain the exact list, including its order. Every result has a one-based `position`; inspect **all** statuses:

| Status | Meaning |
| --- | --- |
| `posted` | A confirmed posting or replay; keep its `transaction.id`. |
| `rejected` | This item failed validation. Other items may have posted. |
| `unknown` | The posting couldn't be confirmed. It **may already be in the ledger**. |
| `not_attempted` | This call did not post this item (for example, it stopped after an interruption, or an original account is no longer available). |

To resume, replay the original ordered list with the same outer key. A batch submitted with a caller-chosen outer key also keeps its original unit, effective dates, budget months and account IDs (including an implicit cash destination). If an original account is no longer available, that item is not newly posted to a substitute. If you received a partial reply, its returned `op_id` can be used even if the server generated it. Each posted or attempted item also has an `op_id`. Use the original explicit key to look up an already-posted item by replaying its single instruction. For unknown or unposted items, **resume through the original whole batch**, not a fresh single call: a single call does not load the batch’s frozen accounting choices. A server-generated outer key returned to an originally unkeyed call preserves receipt identities, but does not freeze account/date defaults for its remaining items. Any explicit per-item key takes precedence over the derived one. Use distinct keys for distinct purchases. No item is posted by a request with duplicate member keys, an oversized list, or a changed list under the same outer key. Keys are nonblank strings, limited to 120 characters after trimming. To correct a rejected item, submit just that item with a fresh key. Never replay the whole list under a new key to correct one entry. If the original receipt has since been undone or can no longer be verified, inspect the ledger instead. Before this receipt-aware Worker, an **outer** batch key was ignored. If an older batch reply was lost, check the ledger before retrying across rollout; the new Worker cannot reconstruct an old prefix from that outer key. An explicitly keyed older item can still be looked up by its supported individual key.

**Telegram.** A parsed Money capture accepts at most 10 items. The reply reports each position, with Undo linked to confirmed IDs. An over-limit request posts none. On a verified redelivery of the **same Telegram update** for the same linked private chat, the bot resumes its saved Money items (including `/spend`) or repeats an undelivered acknowledgement. It does not ask the model to interpret the text again. Default dates, budget months, selected account IDs and base currency are retained for the pending capture. A new message, even with identical text, is a **new** purchase, not a retry. If a reply is missing, check the ledger before submitting again. Telegram redelivery is not guaranteed; this is not a background retry service.

An incomplete capture can resume for up to 24 hours. Only the projected Money items or a receipt acknowledgement are retained for recovery, not the raw chat or model transcript. At most 32 pending captures of at most 32 KiB each are accepted per workspace. A confirmed send discards those details; expired details are compacted on the next relevant capture/read, not by a timed deletion in an idle workspace. Compact terminal markers prevent an old redelivery from being treated as a new purchase. A capture that expired, was never staged (including deliveries to an older Worker), or lacks a verifiable delivery identity cannot be resumed automatically. This change reuses existing ledger keys and workspace metadata; it needs no new migration or historical backfill.
