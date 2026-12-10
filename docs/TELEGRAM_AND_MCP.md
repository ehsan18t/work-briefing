# Telegram Bot & MCP Setup Guide

Work Briefing gives you two fast ways to interact with your tasks, lists, reminders, and meeting memory without opening the web app:

1. **Telegram Bot:** Live 1-minute meeting alerts (with zero false positives on reschedules), daily digests, custom timed reminders, and natural-language text or voice note capture.
2. **MCP Server:** Direct access to 23 tools from any AI assistant that supports HTTP MCP with a `Bearer` token (such as Claude Desktop, Cursor, Antigravity, or Gemini CLI).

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
      { "command": "today", "description": "Today focus, meetings, and pinned lists" },
      { "command": "personal", "description": "Personal tasks and shopping/medicine lists" },
      { "command": "reminders", "description": "Upcoming timed reminders" },
      { "command": "done", "description": "Mark a task done, e.g. /done T-064" },
      { "command": "context", "description": "Search tasks, promises, and meetings on a topic" },
      { "command": "help", "description": "Show examples and commands" }
    ]
  }'
```

Both commands should return `{"ok":true,...}`.

### Step 4 (Each User): Link Your Telegram Account

1. Open your bot in Telegram (`https://t.me/<your_bot_username>`) and tap **Start** (or send `/start`).
2. The bot replies with your numeric **Telegram chat ID** (for example, `123456789`).
3. Open Work Briefing -> **Settings -> Notifications -> Telegram bot**.
4. Paste your **Telegram chat ID** and click **Link**.
5. Click **Send test message** to verify delivery.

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
  * **End-of-day check-in** (default `19:00`): remaining items with a one-tap **Move lower-priority items to tomorrow** button.
* **Custom timed reminders (`R-xxx`):**
  * Always fire at their scheduled time with inline **Done**, **Snooze 15m**, **Snooze 1h**, and **Tomorrow 9am** buttons.

### Natural Language Text & Voice Notes
Send any text message or voice note (up to 8 MB) directly to the bot:
* *"Remind me today at 6pm to buy Napa and Vitamin D"* -> creates a personal task with checklist items and a 6:00 PM reminder.
* *"Add eye drops to my medicine list"* -> appends to your matching pinned personal list (`P-xxx`), or creates one.
* *"What medicines do I need to buy?"* -> shows the unchecked items on your list.
* *"What did I promise Alex?"* -> searches your open tasks, commitments, and meeting memory.
* *"Move my non-urgent tasks to tomorrow"* -> runs a bulk reschedule while keeping urgent items on today.
* *"Also send me a 5-minute meeting reminder"* -> updates `notifications.meeting_minutes_before` to `[10, 5, 1]`.

### Quick Slash Commands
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

### Available MCP Tools (23)

| Group | Tool | What It Does |
| :--- | :--- | :--- |
| **Brief & Tasks** | `get_brief` | Returns today's ranked brief, upcoming meetings, waiting-on-others, FYI notes, and personal lists (`scope`: `all`, `work`, or `personal`). |
| | `search_tasks` | Fast trigram + fuzzy search across all historical tasks (supports `q`, `status`, `scope`, `since`, `until`, `cursor`). |
| | `get_task` | Fetches full details, checklist, evidence, and history for one task ID. |
| | `add_task` | Adds a work or personal task with optional priority, due/planned date, checklist items, and recurrence (`daily`, `weekdays`, `weekly`, `monthly`, `every:N:days`). |
| | `edit_task` | Updates title, status (`complete`/`cancel`/`reopen`), priority, dates, scope, recurrence, or safely appends/toggles checklist items without overwriting existing notes. |
| | `bulk_reschedule` | Moves eligible today tasks (up to `max_priority`) to a target date while keeping higher-priority items untouched. |
| **Notes & Lists** | `dismiss_note` / `reopen_note` | Dismisses or reopens extracted FYI / learning / waiting notes (`F-`, `L-`, `W-`). |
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
