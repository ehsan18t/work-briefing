# Decision log

Trade-offs taken on purpose that could look like mistakes later. Each one was weighed and accepted. Before "fixing" one, read why it was made; to change it, challenge it here and record the outcome.

**What belongs here:** only choices that someone could reasonably question, or undo, and make things worse. That means accepted risks, deliberate shortcuts, and designs that look odd out of context. Running the collector on GitHub Actions is the model example: a known trade-off, chosen for good reasons.

**What does not:** obvious good practice, things GitHub or another provider forces, one-off actions already finished, and general design notes. Those live in the [plan](CLOUD_IMPLEMENTATION_PLAN.md) and the code.

**Decided by:** *Owner* means the owner chose it. *Claude, approved* means Claude proposed it and the owner accepted it. *Claude* means Claude chose it while building, and the owner may overrule it.

Add new entries at the end of their section. Mark a replaced entry **Superseded by D-xx** rather than deleting it. IDs are never reused, so gaps are expected.

## Scope and accepted risks

| ID | Date | Decided by | Decision | Why it is acceptable | Revisit when |
| --- | --- | --- | --- | --- | --- |
| D-01 | 2026-12-09 | Owner | **The hosted version is a free-tier proof of concept** for one or two users, not a product. | The goal is a real hosted demo at no cost. Going public means separate, paid infrastructure ([Production, later](CLOUD_IMPLEMENTATION_PLAN.md#production-later)). | Before inviting more than a few people. |
| D-02 | 2026-12-09 | Owner | **The collector runs on GitHub Actions,** and GitHub's Actions terms are accepted as a demo risk: the terms aim hosted runners at building and testing software. | Free, needs no billing account (Google Cloud Run does), and runs the Python engine unchanged. Each person runs on their own account, so any restriction falls on that account. | Production moves the collector elsewhere. |
| D-03 | 2026-12-09 | Owner | **Work data is processed on Turso, Cloudflare, GitHub and Gemini** without a recorded employer approval. | The owner's call for the demo. | If the employer objects, or other people's data is involved. |
| D-04 | 2026-12-09 | Owner | **Free-tier Gemini is used,** although Google may use unpaid-tier content to improve its products. Each user brings their own key and makes that choice. | No cost. | Before any user whose data must not reach Google. |
| D-05 | 2026-12-09 | Claude, approved | **The Google OAuth client is published "In production" without verification.** Users click through Google's "unverified app" warning. | Testing mode expires refresh tokens after 7 days, which breaks laptop-off refresh. Verification of restricted scopes is out of reach for a demo. | More than a handful of users, or the 100-user unverified cap. |
| D-06 | 2026-12-09 | Claude | **Only invited emails can sign up** (`ALLOWED_EMAILS` Worker secret). | Each sign-up creates a Turso database, and the free tier allows 100. | Opening sign-up. |

## Repository and collector

| ID | Date | Decided by | Decision | Why it is acceptable | Revisit when |
| --- | --- | --- | --- | --- | --- |
| D-10 | 2026-12-09 | Owner | **The project repository is public,** and so are its Actions logs. | Standard runners are free only in public repositories. Logs are quiet by default (D-26). | If private logs are needed: a private copy from "Use this template", with paid minutes. |
| D-14 | 2026-12-09 | Claude | **The owner's public identifiers may appear in public files:** the GitHub handle, the Cloudflare subdomain and the Turso org name. The work account, employer and clients may not. | The handle and subdomain are public anyway as the repository owner and the site address. | — |
| D-20 | 2026-12-09 | Owner | **Each user's refresh runs on their own GitHub account:** the project repository for the owner, a fork for anyone else. No second GitHub account is needed. | Free compute per user, and each person's secrets stay in their own repository. | Production. |
| D-21 | 2026-12-09 | Owner | **A fork owner may have to enable workflows by hand.** | GitHub disables workflows in forks; the upstream repository cannot change that. A one-time manual step is acceptable. | — |
| D-23 | 2026-12-09 | Owner | **For now the owner's dispatch token is the owner's `gh` login token** (classic, `repo` and `workflow`). It is broader than the fine-grained token the setup guide asks for. | Approved while the owner was away; a fine-grained token needs the owner's browser. | Replace it with a fine-grained token at the next chance. |
| D-24 | 2026-12-09 | Owner | **Broad tokens are not refused.** A classic token with more than `repo` is accepted, and the docs warn instead. | The owner asked to remove the "refused if scopes beyond repo" rule. | — |
| D-26 | 2026-12-09 | Owner | **Debug logs exist** and can be turned on for one run, although the log is public. They are off by default, and the website warns first. | Failures must be diagnosable; use a test account when debugging. | — |
| D-27 | 2026-12-09 | Claude | **The six-hourly workflow schedule never starts a refresh.** It only picks up a run the website queued but could not dispatch. Daily refreshes come from the Worker's Cron Trigger. | Prevents double runs and double Gemini usage. It looks like a schedule that "does nothing", by design. | — |
| D-61 | 2026-12-09 | Claude, approved | **Deploys and migrations are manual** from the owner's machine. There is no deploy workflow. | No deploy credentials stored in the public repository. | When deploys become frequent. |

## Data and design

| ID | Date | Decided by | Decision | Why it is acceptable | Revisit when |
| --- | --- | --- | --- | --- | --- |
| D-30 | 2026-12-09 | Claude | **The databases are in Mumbai** (`aws-ap-south-1`), although GitHub runners are mostly in the US. | The website is used near the owner. The job copies the database once and writes back in a few large requests, so distance barely matters to it. | Users far from Mumbai. |
| D-31 | 2026-12-09 | Claude | **The Worker holds broad Turso credentials:** a group token for all workspaces, and the platform token that creates databases. | Needed for self-service sign-up. Both are Worker-only secrets. | Production: narrower credentials on a paid plan. |
| D-32 | 2026-12-09 | Claude | **The owner's data belongs to the work email** from `config.yaml`. Signing in with any other allowlisted account, including the owner's personal one, creates a separate, empty user. | The data comes from the work Google account. | — |
| D-33 | 2026-12-09 | Claude | **The job runs the unchanged local engine on a SQLite copy** and writes back changed rows, rather than querying Turso directly. | It reuses the engine and its tests as they are, and avoids a network round trip per statement. The write-back's merge rules are what make it safe. | — |
| D-35 | 2026-12-09 | Claude | **A synthetic user,** `second-user@example.com`, lives in production. | The isolation checks need a second user without a second GitHub account. | Remove before real users if it confuses anyone. |
| D-41 | 2026-12-09 | Claude, approved | **The website never holds the GitHub, Jira or Gemini credentials.** So it cannot list repositories or Jira projects live, and pickers show only what the last run found. | Those secrets stay in the user's own runner repository. | Production: OAuth apps and server-side credentials. |
| D-43 | 2026-12-09 | Claude | **The Google ID token's signature is not checked.** Its `aud` and `iss` are. | It comes straight from Google's token endpoint over TLS, which OpenID Connect Core 3.1.3.7 allows instead of a signature check. | If tokens ever arrive by another path. |
| D-45 | 2026-12-09 | Owner | **The bot uses a bearer key, not MCP OAuth.** | The owner said a bearer header is fine for the "Dot" client. | If a client needs MCP OAuth. |
| D-51 | 2026-12-09 | Owner, and Claude | **"Info" items are never tasks** unless the user is named. Security advisories about the user's projects' tools become info notes instead of being ignored. | Owner: info is knowledge to keep up with, acted on only if needed. Claude: advisories were silently dropped before. | — |
| D-52 | 2026-12-09 | Claude | **A model outage counts as "partial", not "failed",** when the data synced. | Synced data is worth keeping; the AI work waits for the next run. | — |
| D-53 | 2026-12-09 | Claude | **Runner database tokens expire after 90 days,** so a runner that is not updated stops refreshing. | Leaked tokens should not live forever. The website warns two weeks before, and **Revoke all** cuts off every earlier token at once. | If renewal becomes a chore: automate it. |
| D-54 | 2026-12-09 | Claude | **The Jira token is sent only to the runner's `JIRA_SITE` secret.** Jira needs one more setup step, and changing site means changing it in two places. It is a secret, not a variable, because GitHub prints variables in public logs. | The website must not be able to redirect a runner's credentials (F-05). | — |
| D-55 | 2026-12-09 | Claude | **Switching to another Google account keeps what the old account collected.** The switch must be confirmed; read positions restart, but earlier items stay until closed. | Deleting a user's tasks on a switch would lose work; keeping per-account copies is more than a demo needs. | If switching accounts becomes common. |
| D-56 | 2026-12-09 | Claude | **A closed review from a synced repository reopens only for a request made after it was closed.** A failed timeline read keeps it closed. | The plan's rule: ambiguity keeps it closed, so a missed re-request is possible but rare. | — |
| D-57 | 2026-12-09 | Owner, and Claude | **Search covers every task through a trigram index in the workspace database, kept current by triggers on `tasks`.** Typos are matched by shared three-letter pieces, then the Worker re-ranks at most 500 candidates; a match only deep in long notes ranks below title matches. Words under three letters match only as title or project prefixes. The runner does not copy triggers, so job version 4 is required. | Owner: the bot must be able to find anything, not just recent tasks. Claude: the database does the scanning, so the Worker stays within its 10 ms CPU limit at any size. | If matching by meaning is needed: vector search. |

## Owner's environment

| ID | Date | Decided by | Decision | Why it is acceptable | Revisit when |
| --- | --- | --- | --- | --- | --- |
| D-60 | 2026-12-09 | Owner | **Credentials live in the git-ignored `.env`,** including `WORKER_APP_KEY`, which encrypts the stored Google and dispatch tokens. Lose it and every user must reconnect. | The owner chose `.env` as the place for keys. | Before anyone else administers the demo. |

## Open findings (not decisions)

These came from a code review on 9 December 2026 and were confirmed bugs or gaps, not deliberate choices. All were fixed the same day; where a fix is itself a trade-off, it is recorded above. Move one to a decision only if the owner chooses to accept it.

| ID | Finding | Severity | Status |
| --- | --- | --- | --- |
| F-01 | A checkpoint can overwrite a website edit made between the job's read and its write. | High | Fixed: conditional writes on the website's columns; a conflict redoes the merge |
| F-02 | An interrupted checkpoint can mark inputs processed before their task is saved. | High | Fixed: one transaction per checkpoint; a split write sends results first |
| F-03 | An expired job keeps its claim generation and can still write, or mark a failed run succeeded. | High | Fixed: expiry bumps the claim generation; writes and finish require a running run |
| F-04 | A backlog larger than the day's model allowance makes no AI progress (whole-backlog preflight). | High | Fixed: no up-front refusal; progress until the allowance runs out |
| F-05 | The Jira token is sent to whatever site the website settings name; the runner does not pin it. | High | Fixed: runner-pinned `JIRA_SITE`, same-host redirects only (D-54) |
| F-06 | With every Google source off, Connect requests every Google scope, despite what the UI says. | Medium | Fixed: Connect needs an enabled Google source and asks only for its scopes |
| F-07 | Renaming a PR can reopen a completed review (engine's `closed_token` rule, flagged in the plan). | Medium | Fixed: reopens only for a request after closure (D-56) |
| F-08 | Connecting a different Google account reuses the previous account's Gmail cursor and cache. | Medium | Fixed: switching asks first and resets read positions (D-55) |
| F-09 | A rejected chunk or failed transcript can leave work pending while AI reports "ok". | Medium | Fixed: rejected chunks and failed transcripts make AI "partial"; transcripts are counted |
| F-10 | Discovery ignores the GitHub and Jira on/off switches, and stale options are never removed. | Medium | Fixed: discovery honours the switches; complete listings replace old ones |
| F-11 | Database-token reveals mint non-expiring tokens with no single-token revocation. | Medium | Fixed: 90-day tokens, expiry warning, Revoke all (D-53) |
| F-12 | A stale Settings tab could save one account's settings into another after switching accounts. | Low | Fixed: every request names the tab's account; other tabs reload on sign-out |

The second review (swarm, 9 December 2026) found that F-01, F-03, F-09, F-11 and F-12 are only partly fixed. Its findings, with status and a work log, are in [REVIEW_FINDINGS.md](REVIEW_FINDINGS.md).
