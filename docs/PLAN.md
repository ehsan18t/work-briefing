# Rebuild plan

Status: built, except step 8 (testing with real LLM runs). Layouts are in [BRIEFING_MOCKUPS.md](BRIEFING_MOCKUPS.md).

## What is wrong today

Measured on the latest full briefing (`briefings/LATEST.md`) and `workspace.db`.

1. **IDs without titles.** The AI writes lines such as "T-007, T-013, T-086-T-095", so every line needs a lookup in a table below.
2. **Priority means nothing.** Most rows are `urgent` or `high`. Security broadcasts fill the top, while tasks due weeks ago look the same as new ones.
3. **No links and no reason.** Nothing says why an item is ranked where it is, or opens its source.
4. **Only the last chunk is visible.** Each chunk writes its own briefing, and `LATEST.md` gets the prose of the final one.
5. **The AI does work code does better.** It creates tasks for PRs, issues and invites whose state the APIs already give exactly. This causes duplicates and stale tasks.
6. **Expensive bookkeeping.** Source keys average 51 characters and are repeated for every ignored item, about 32 output tokens each.

## Core change

**The AI extracts facts. Code keeps identity and state, ranks, and writes the page.**

| Job | Today | Planned |
| :--- | :--- | :--- |
| PRs, Jira issues, invites | AI creates tasks | Code creates and closes them by permanent ID |
| Chat, email, meetings | AI | AI, facts only |
| Priority | AI chooses a word | Code, from facts, with the reason shown |
| Briefing page | AI prose per chunk | Code, once, from the database |
| Feedback | CLI commands | Ticks and deletions on the page, CLI still works |

Rendering from the database makes the page complete after any number of chunks, identical across models, and safe to rebuild on the same day without any LLM call.

## 1. Models

As agreed: `models` hold provider, ID, thinking, limits and chunk budgets. `profiles` choose one model per step.

| | Flash Lite | Hydrogen |
| :--- | ---: | ---: |
| API ID | `gemini-3.5-flash-lite` | `gemini-4-hydrogen` |
| RPM / TPM / RPD | 15 / 250K / 500 | 5 / 250K / 20 |
| Output limit, from the API | 65,536 | 65,536 |
| Chunk input budget | 60K | 120K |
| Chunk output budget | 30K | 30K |

- Half the output limit is left for thinking.
- Both models support `countTokens`, so the finished prompt is counted exactly instead of estimated.
- One pacer per model. The daily count lives outside `workspace.db`, resets at midnight Pacific, and is checked before the first call.
- Daily-limit errors are not retried. A stopped run keeps its finished chunks.

## 2. Chunking

- Built from groups, not dates. A chat or email thread, a meeting, a PR and an issue each stay whole.
- Groups about the same PR or issue stay together up to 25% of a chunk. A meeting stays with its calendar event.
- The next group that does not fit starts the next chunk. Order follows each group's latest message and is never rearranged to fill gaps.
- A group too big for an empty chunk is cut between messages, and each part repeats the thread start as context. An oversized transcript is cut at speaker changes and its extractions are merged.
- Both token budgets apply. There is no item limit.

## 3. Structured items, without AI

| Source ID | Created when | Closed when |
| :--- | :--- | :--- |
| `jira:<site browse URL>` ([cutover](JIRA_IDENTITY.md); legacy: `jira:KEY`) | Assigned to me and not Done | Done, or no longer mine |
| `review:owner/repo#N` | My review is requested | I reviewed, or the request or PR is gone |
| `github:owner/repo#N` | My open PR needs action: changes requested, CI failing, conflicts | Fixed, merged or closed |
| `rsvp:event` | My response is pending | I responded, or the event ended |

- A source that failed to sync closes nothing. Missing data is never evidence.
- A PR attached to a ticket is shown on the ticket's line.
- A dropped item returns only on new activity after the drop.
- Deadline events (freeze, release, cutoff) become schedule markers, never invites.

## 4. What the AI returns

Validated JSON, with a response schema where the provider supports one.

- Short aliases (`c12`, `m3`) replace source keys. Code maps them back.
- Ignored items are lists per reason: `"ignored": {"chatter": ["c1", "c4"], "not_mine": ["c9"]}`. Every alias must still appear somewhere, so nothing is dropped silently.
- For each ask: `kind` (reply, task), `title`, `asked_by`, `due`, `due_quote`, `waiting`, `impact` (production, release, blocks someone, none), `refs`, `project`, `evidence`.
- **No priority field.** Facts need evidence: a due date without a quote is rejected, and `waiting` needs a named person.
- `updates` to existing tasks, and `resolved` with the alias that proves it.
- `fyi` and `learning` entries, kept in their own table. They are never tasks.
- `waiting_on_others`: promises made to me.
- A duplicate source on a new task is turned into an update, or left for the next run. It never creates a second task.
- Vulnerability broadcasts never become tasks unless someone names me or one of my projects.

Prompt text is split: rules that never change come first, then the data. The manual `daily` workflow uses the same prompt and format.

## 5. Ranking

Code applies the first rule that matches and prints the reason on the line.

| Tier | Rule |
| :--- | :--- |
| **Now** | Due today or tomorrow, overdue up to 14 days, production impact, or a release blocker before its deadline |
| **Today** | A named person waits on me, a review is requested, changes are requested or CI fails on my PR, an invite within 2 days, or Jira Highest |
| **This week** | Due within 7 days, Jira In Progress or QA on me, or a meeting commitment |
| **Later** | Everything else |
| **Still relevant?** | Overdue by more than 14 days, or no activity for 21 days. Never mixed with urgent work |

- Within a tier: overdue, due time, impact, person waiting, then age.
- **Now** shows at most 5 and **Today** at most 8. The rest are counted on one line and stay reachable below.
- Three or more reviews from one author become one line with a nested list.
- Thresholds are in `config.yaml` under `ranking`.

## 6. Page and feedback

- Layout A. One bold title per line, one gray-weight detail line with links, reason and age. 12-hour times in `user.timezone`.
- Tick = done. Deleted line = drop. Edited title = new title, kept from then on.
- Safety: deletions are ignored when the page lost more than half of its lines or cannot be parsed. Feedback is applied before the sync, listed in the terminal, and reversible with `undo`.
- A failed source shows one line at the top until it recovers.
- FYI entries expire after 3 days. Seen learning links never repeat.

## 7. What I take from the older prompt

- **Keep:** permanent IDs, extract once, close only on positive evidence, my wording wins, parking, FYI expiry, the failed-source line, the line format.
- **Change:** priority is the page structure rather than an order inside sections.
- **Leave:** Notion and its schema, colors as meaning, re-reading seven days on every run, nine fixed sections.

## 8. Data changes

- `tasks`: `kind`, `link`, `refs`, `waiting_on`, `impact`, `due_quote`, `first_seen`, `last_activity`, `last_shown`, `user_title`.
- New tables: `fyi`, `waiting_on_others`, `page_lines` (what each page showed, for reading feedback).
- Chat mentions (`<users/ID>`) are resolved, so "addressed to me" is a fact rather than a guess.
- Existing tasks are migrated after a backup. The first run can also rebuild them from stored data.

## 9. Order of work

| Step | Content | Proof it works |
| :--- | :--- | :--- |
| 0 | `git init` and a first commit of the current code | Every later step can be reverted |
| 1 | Models, profiles, pacers, daily count | Unit tests with a fake clock |
| 2 | Grouping and chunking | Every pending item in exactly one chunk, no group split that fits |
| 3 | Data changes and structured items | Run on a database copy, compare with live GitHub and Jira |
| 4 | AI format, prompt and validator | Recorded replies, including bad ones |
| 5 | Ranking and page | Fixed database gives a fixed page |
| 6 | Feedback reading | Tick, drop, edit, emptied file, reordered lines |
| 7 | Docs | |
| 8 | Testing with you | Flash Lite first, then one Hydrogen run |

Tests become part of the project in `tests/`.

## Assumptions

1. The page stays a local Markdown file.
2. The manual `daily` workflow stays.
3. Two of the configured projects have no synced repos yet, so their PR work comes only from chat and email.
4. Only your own review requests count, not team requests.
5. Read-only everywhere: nothing is ever sent, reacted to or changed in Google, GitHub or Jira.

## Risks

- **Flash Lite may extract differently from Hydrogen.** Testing on one does not prove the other, so step 8 compares both on the same chunk.
- **Wrong facts give a wrong rank.** The reason printed on each line makes this visible.
- **Feedback depends on the file being edited on this PC** between runs.
