# Processing the AI Backlog by Hand

If the Gemini API is temporarily unavailable or hits its daily quota (a refresh shows **AI extraction: Failed** or **Partial**), all synced emails, chat threads, and transcripts stay safely stored in your workspace database. You can process those waiting items using any local coding assistant (such as Gemini CLI, Claude Code, or Antigravity) instead of waiting for the next refresh.

The helper `jobs/manual.py` handles all database work: it downloads a local copy of your workspace, writes one extraction prompt at a time, validates each reply with the exact same rules the runner uses, and pushes results back with safe conditional merges. The assistant only produces the JSON replies.

## Before You Start

* Run this on a machine that has `.env` with `TURSO_ORG` and `TURSO_API_TOKEN`, plus Python with `requirements.txt` installed.
* Make sure no refresh is currently running (the helper refuses to pull while a run is active).
* Do not click **Refresh now** in the web app until the assistant has finished and pushed.
* Remember that message contents are sent to whichever AI assistant you run this prompt in.

## Copy-and-Paste Prompt

Open this repository in your assistant, replace `YOUR_EMAIL` with the email you sign in with, and paste:

```text
You are processing the AI backlog of my Work Briefing workspace by hand because the Gemini API
was unavailable or out of quota. Work in this project folder and use only the helper
`python -m jobs.manual`.

Do exactly this:

1. Run `python -m jobs.manual pull YOUR_EMAIL`.
   - If it says a refresh is running, stop and tell me.
   - If it says an earlier local copy exists, stop and ask me before using `--force`.
2. Loop until the helper says "Nothing left to process":
   a. Run `python -m jobs.manual next`. It writes the next prompt to `manual/prompt.txt`.
   b. Read `manual/prompt.txt` completely. You are now the extraction model it describes: follow
      its rules and JSON shape exactly. Copy `batch_id` verbatim. Use only aliases and IDs that
      appear in the prompt. Base every fact on the messages; never invent people, dates, or tasks.
      When the prompt says something must not become a task, do not make it one.
   c. Write your reply to `manual/reply.json`: ONE JSON object, no Markdown code fences, no comments.
   d. Run `python -m jobs.manual apply manual/reply.json`.
      - If it is rejected, read the validation errors, fix only what they name, and apply again.
      - After three rejections on the same prompt, stop and show me the errors. Do not use
        `--salvage` unless I approve it.
   e. Briefly note the counts (added / updated / closed), then continue the loop.
3. Run `python -m jobs.manual push` and show me its output.
4. Delete the `manual/` folder so no private work data stays on disk.
5. Summarize how many prompts you processed, how many tasks were added, updated, and closed,
   and anything you were unsure about.

Rules:
- Do not edit any code, configuration, or database file, and do not run any other command that
  writes data. Only `python -m jobs.manual` may write.
- Do not print raw message contents in your summaries beyond task titles.
- If anything unexpected happens, stop and ask me instead of working around it.
```

## Afterward

Refresh the web app: new tasks and notes appear immediately on **Today** and **All tasks**. Subsequent automated refreshes continue normally without re-processing items you already handled.

If you stop midway, processed chunks remain only in `manual/` until pushed. Run `python -m jobs.manual push` to upload your progress, or `python -m jobs.manual pull YOUR_EMAIL --force` later to start fresh.
