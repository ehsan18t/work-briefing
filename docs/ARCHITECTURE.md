# Architecture

**The AI extracts facts. Code keeps identity and state, ranks, and writes the page.**

```text
Google, GitHub, Jira -> connectors -> raw_items, transcripts
                                        |
   calendar, github, jira               |   chat, email, meetings
   core/structured.py (no AI)           |   core/groups.py -> core/extract.py <-> AI
                  \                     |     /
                   +------------->   tasks, notes
                                        |
                        core/ranking.py -> core/page.py -> briefings/LATEST.md
                                        ^                        |
                                        +---- your page edits ---+
```

## Identity

Every raw item has its platform ID. A task from a ticket, review request, PR or invite has a permanent `source_id` (`jira:KEY`, `review:owner/repo#N`, `github:owner/repo#N`, `rsvp:series`). An edited message updates the task it created. The same review or QA ask from two channels is one task.

## Closing

- A source that was not read completely opens and closes nothing. Missing data is never evidence.
- Structured items close on their live state. What you closed or dropped returns only when the source changes.
- Reviews and QA asked for in messages close when every PR or issue they name is finished. A bare `#N` in the title blocks this, because numbers repeat across repositories.
- Other asks close when a message proves it, by a tick, or with `close`.

## Chunks

A chat thread, a direct-message conversation (gaps under 4 hours), an email thread and a meeting are groups and stay whole. Groups naming the same PR or issue form a cluster of up to 25% of a chunk. Clusters are ordered by their latest message. One that does not fit starts the next chunk. Only a group larger than an empty chunk is cut, between messages, with the earlier part as context. Both the input and output token budgets of the model apply. The finished prompt is counted by the provider before sending, and whole clusters are removed until it fits.

## Replies

One JSON object, checked in `core/extract.py`:

- Every alias appears as evidence or under an ignore reason.
- A due date needs words found verbatim in its evidence.
- Task IDs and aliases must exist. Tasks tracked by code cannot be resolved by the AI.
- A rejected reply is sent back with its errors. After the last retry the valid part is applied and the rest stays pending.

## Ranking

| Tier | First rule that matches |
| :--- | :--- |
| Still relevant? | Overdue by more than 14 days, or undated and quiet for 21 |
| Now | Overdue, production impact, blocks a release, due today or tomorrow |
| Today | Someone waits, review requested, CI failing, conflicts or changes requested, blocks someone, Jira Highest, invite within 2 days |
| This week | Due within 7 days, Jira In Progress, QA asked of you, meeting commitments, other invites |
| Handed off | Jira status in `jira.handed_off_statuses` with no open PR |
| Later | Everything else |

Thresholds are in `config.yaml` under `ranking`.

## Page edits

`pages` stores what each page showed. Before a run, changed pages are compared with it. Deletions are ignored when more than half of the lines are gone, and an ID that still appears anywhere is not a deletion. `undo` re-renders the page, so reverted edits are not applied again.

## Time

Timestamps are stored in UTC. Everything shown, and `--from-date` / `--to-date`, uses `user.timezone`.

## Limits

Each model has its own pacer at 80% of its per-minute limits. Requests per day are counted in `llm_usage.json`, outside the database, so `undo` does not reset them. The count follows midnight Pacific. Google APIs share `connectors/rate_limit.py`.

## Known limits

- Chat is read by creation time, so an edit to a message older than the last sync is not seen.
- A newly added Space has no history until `backfill` runs.
- Jira comments and PR comments are not read.
