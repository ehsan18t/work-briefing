# Processing the AI Backlog by Hand

If the Gemini API is temporarily unavailable or hits its daily quota (a refresh shows **AI extraction: Failed** or **Partial**), all synced emails, chat threads, and transcripts stay safely stored in your workspace database. You can process those waiting items using any local coding assistant (such as Gemini CLI, Claude Code, or Antigravity) instead of waiting for the next refresh.

The helper `jobs/manual.py` handles all database work: it downloads a local copy of your workspace, writes one extraction prompt at a time, validates each reply with the exact same rules the runner uses, and pushes results back with safe conditional merges. The assistant only produces the JSON replies.

## Before You Start

* Run this on a machine that has `.env` with `TURSO_ORG` and `TURSO_API_TOKEN`, plus Python with `requirements.txt` installed.
* Make sure no refresh is currently running (the helper refuses to pull while a run is active).
* Do not click **Refresh** in the web app until the assistant has finished and pushed.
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
3. Run `python -m jobs.manual push` and show me its output. If it stops, keep manual/ and all replies; do not proceed to cleanup.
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

A push checks for intervening refreshes and other current-version engine writes before
each transaction. A large push can leave earlier chunks committed if a later chunk
stops. For an interrupted push, first retry **from the same folder**; the helper uses
its private base.db journal to confirm which chunk committed. If it reports a stale
or legacy snapshot, do not force it or reuse its batch IDs. Keep the old folder
privately, pull into a fresh folder, and review what is still pending before applying
anything again. Ordinary website edits do not by themselves invalidate the pull.

Use the current helper for every manual push/import. Older manual binaries do not
participate in the write fence; finish or set aside old manual sessions before upgrading.

Recovery requires the original local.db and base.db together. A new hosted job after
a runner's temporary directory was lost starts from the current workspace; it cannot
resume the old private journal. Review partial results before starting another backfill.

### Meeting batches and retries

A meeting can span several prompts. Each applied reply records only the statements
it accounted for; unfinished statements stay pending even after pushing and
pulling a fresh workspace. A task or note still links to the original document.
A changed extraction starts a new version. If a reply predates statement
tracking, refers to a changed meeting, or overlaps work already applied,
export a fresh prompt instead of reusing that reply.

A single statement that cannot fit is not submitted for generation or silently
truncated. Other work can proceed. To handle it, raise the relevant model chunk limit (and
`next --tokens` if applicable) or shorten and re-save the extraction.
Already-bundled historical meetings are not reopened. After the first partial
apply, older automatic runners and manual export tools skip that meeting. Only
an updated runner can report its remaining work and finish it. Older tools
cannot apply a new meeting prompt, or an unapplied legacy prompt superseded by
accepted work on the same file. They can still process unrelated, ordinary
batches. A local SQLite trigger also refuses an older CLI’s late registration
if that CLI was already counting tokens when the upgraded engine claimed the
file. There is no hosted workspace migration: snapshot write-back sends rows,
not this trigger or any DDL, to Turso.

Use the updated engine for a deliberate re-import or task rebuild;
restore a matching pre-upgrade backup before an intentional rollback.

### Reviewing open tasks and waiting notes

Run `python -m jobs.manual review-next`, answer that prompt, then run
`python -m jobs.manual review-apply manual/reply.json`. Use the same helper for
the eventual push. Old saved review manifests have no per-item evidence: keep
your files, run `review-next --rebuild` and answer the new prompt rather than
reusing an old reply. Do not run review-apply while a push is in progress.

A later message must belong to that item's candidates and come after its latest
known ask. Task delivery messages must be from you; waiting-note delivery can be
reported by either side. A named terminal PR/ticket is evidence of its current
state, not that someone sent a separate email or document. Filing a ticket needs
a matching issue you reported with a known later Jira creation time. The model
still judges the meaning of the content; a message alias alone doesn't establish
what was delivered.

Chat edit times and Jira creation times are available when the connector observes
them. They aren't reconstructed from fetch/update times. Existing historical
rows may lack this information; there is no historical repair in this change.
Dated meeting titles supply the meeting day, not a fictional time of day.
Changes to the reviewed item, its sources, or a cited row can invalidate a saved
decision. A waiting-note duplicate requires a distinct open survivor; an
intervening closure of that survivor at checkpoint/push keeps the subject open
without discarding other valid changes. These checks do not lock a survivor
against a deliberate *later* dismissal.
