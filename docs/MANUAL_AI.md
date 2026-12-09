# Processing the AI backlog by hand

When the Gemini API model is unavailable (a refresh shows **AI extraction: Failed**), the collected items wait in your workspace. You can process them with any assistant that can run commands in this project, such as Gemini CLI, instead of waiting for the next refresh.

The helper `jobs/manual.py` does the database work: it copies your workspace locally, writes one prompt at a time, checks each reply with the same rules the refresh uses, and sends the results back with the same safe merge. The assistant only writes the replies.

**Before you start**

- Run it on the computer that has this project's `.env` (it needs `TURSO_ORG` and `TURSO_API_TOKEN`) and a Python with `requirements.txt` installed.
- Make sure no refresh is running. The helper refuses while one is.
- Don't press **Refresh now** until the assistant has finished and pushed.
- Your messages go to the assistant you use. With a Gemini subscription that is Google, as with the API.

## The prompt

Open the project in your assistant, replace `YOUR_EMAIL` with the email you sign in with, and paste:

```text
You are processing the AI backlog of my Work briefing workspace by hand, because the Gemini API
model was unavailable. Work in this project folder and use only the helper `python -m jobs.manual`.
On this computer, run Python as `py -3.15` if `python` lacks the project's packages.

Do exactly this:

1. Run `python -m jobs.manual pull YOUR_EMAIL`. If it says a refresh is running, stop and tell me.
   If it says an earlier copy exists, stop and ask me before using --force.
2. Loop until the helper says "Nothing left to process":
   a. Run `python -m jobs.manual next`. It writes the next prompt to manual/prompt.txt.
   b. Read manual/prompt.txt completely. You are now the extraction model it describes: follow its
      rules and its JSON shape exactly. Copy the batch_id exactly. Use only the aliases and IDs
      that appear in the prompt. Base every fact on the messages; never invent people, dates or
      tasks. When the prompt says something must not become a task, don't make it one.
   c. Write your reply to manual/reply.json: ONE JSON object, no Markdown fences, no comments.
   d. Run `python -m jobs.manual apply manual/reply.json`.
      - If it is rejected, read the errors, fix only what they name, and apply again.
      - After three rejections of the same prompt, stop and show me the errors. Do not use
        --salvage unless I say so.
   e. Briefly note the result (added / updated / closed counts), then continue the loop.
3. Run `python -m jobs.manual push` and show me its output.
4. Delete the manual/ folder: it holds private work data.
5. Summarize: how many prompts you processed, how many tasks were added, updated and closed,
   and anything you were unsure about.

Rules:
- Do not edit any code, configuration or database file, and do not run any other command that
  writes data. Only the helper may write.
- Do not print message contents in your summaries beyond task titles.
- If anything unexpected happens, stop and ask me rather than working around it.
```

## Afterwards

Open the website: the new tasks are on **Today** and **All tasks**. The next refresh carries on normally; anything already processed is not sent to the AI again.

If you stop midway, the processed chunks are only in `manual/` until you push. Run `python -m jobs.manual push` to keep them, or `python -m jobs.manual pull YOUR_EMAIL --force` later to start over.
