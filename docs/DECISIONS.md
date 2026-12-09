# Decision log

Choices made on purpose, with the reason for each. A review that flags one of these is not reporting a bug: challenge the decision here instead, and record the outcome.

Each entry has an ID, the date, what was decided, why, and when to revisit it. Add new decisions at the end of their section; never delete one. Mark a replaced decision **Superseded by D-xx**.

Known bugs and review findings are not decisions. They are listed separately under [Open findings](#open-findings-not-decisions).

## Scope and risk

| ID | Date | Decision | Why | Revisit when |
| --- | --- | --- | --- | --- |
| D-01 | 2026-12-09 | The hosted version is a **free-tier proof of concept** for one or two users. | The owner wants a real hosted demo at no cost. Going public needs separate, paid infrastructure ([Production, later](CLOUD_IMPLEMENTATION_PLAN.md#production-later)). | Before inviting more than a few people. |
| D-02 | 2026-12-09 | **GitHub's Actions terms are accepted as a demo risk.** The collector runs on GitHub-hosted runners although the terms aim them at building and testing software. | Owner's call: "just for demo purposes". Each person runs on their own account, so any restriction falls on that account. | Production moves the collector elsewhere. |
| D-03 | 2026-12-09 | **Processing work data on Turso, Cloudflare, GitHub and Gemini is the owner's decision.** The plan cannot establish employer approval. | Recorded so a review does not treat it as an oversight. | If the employer objects, or before real data of other people is involved. |
| D-04 | 2026-12-09 | **Free-tier Gemini is used,** although Google may use unpaid-tier content to improve its products. Each user brings their own key and makes that choice. | No cost. Production uses paid keys only. | Before any user whose data must not reach Google's training. |
| D-05 | 2026-12-09 | **The Google OAuth client is published "In production" without verification,** under the personal-use exemption. Users see Google's "unverified app" warning and click through it. | Testing mode expires refresh tokens after 7 days, which breaks laptop-off refresh. Verification of restricted scopes is out of scope for a demo. | More than a handful of users, or the 100-user unverified cap. |
| D-06 | 2026-12-09 | **Only invited emails can sign up** (`ALLOWED_EMAILS` Worker secret). The owner's personal and work addresses are on it. | Each sign-up creates a Turso database; the free tier allows 100. | Opening sign-up. |

## Repository and history

| ID | Date | Decision | Why | Revisit when |
| --- | --- | --- | --- | --- |
| D-10 | 2026-12-09 | **The project repository is public:** `ehsan18t/work-briefing`. | Standard GitHub runners are free only in public repositories, and forks of public repositories are public. | If private logs are needed: a private copy from "Use this template", paid minutes. |
| D-11 | 2026-12-09 | **History was rewritten** to remove `config.yaml` and the owner's employer, client, colleague and ticket names; the files at HEAD were proven unchanged. `main` is the only branch. | The repository had to become public. | — |
| D-12 | 2026-12-09 | **A pre-rewrite bundle is kept locally** in `backups/` (git-ignored). It still contains the old personal data. | A way back if the rewrite lost something. The owner may delete it. | When the owner is satisfied with the rewrite. |
| D-13 | 2026-12-09 | **`config.yaml` stays local and ignored;** `config.example.yaml` is the committed template with fictional values (Northwind). Mockups use fictional names. | Personal and employer data must never be tracked. | — |
| D-14 | 2026-12-09 | **The owner's personal identifiers in public files are accepted:** the GitHub handle `ehsan18t`, the Cloudflare subdomain `ahsan-khan`, and the Turso org name. The owner's work account name, employer and clients are not. | The handle and subdomain are public anyway as the repository owner and site address. | — |

## Collector on GitHub Actions

| ID | Date | Decision | Why | Revisit when |
| --- | --- | --- | --- | --- |
| D-20 | 2026-12-09 | **Each user's refresh runs in their own runner repository:** the project repository for the owner, a fork for anyone else. **No second GitHub account is needed.** | Free compute that scales per user, with each person's secrets in their own repository. | Production. |
| D-21 | 2026-12-09 | **Forks may need workflows enabled by hand** in the Actions tab. Accepted. | GitHub disables scheduled workflows in forks; the upstream repository cannot change that. | — |
| D-22 | 2026-12-09 | **The website starts refreshes instantly** with `workflow_dispatch`, using a per-user dispatch token. GitHub returns 200 with `workflow_run_id`, or 204. | The owner wants instant start rather than polling. | — |
| D-23 | 2026-12-09 | **For now the owner's dispatch token is the owner's `gh` login token** (classic, `repo` and `workflow`), stored sealed in the control database. Others use a fine-grained token: their runner repository only, Actions read and write. | The owner approved this while away; a fine-grained token needs the owner's browser. | Replace with a fine-grained token at the next opportunity. |
| D-24 | 2026-12-09 | **No refusal of broad tokens.** A classic token with more than `repo` is accepted; the docs warn instead. | The owner asked to remove the "refused if scopes beyond repo" rule. | — |
| D-25 | 2026-12-09 | **The GitHub data token secret is `BRIEFING_GITHUB_TOKEN`,** passed to the job as `GITHUB_TOKEN`. | GitHub reserves secret names starting with `GITHUB_`. | — |
| D-26 | 2026-12-09 | **Logs are quiet by default:** the job prints only run ID, stage, counts, duration, state and error category. **Debug logs are per run,** off by default, and the website warns that the log is public. | Actions logs in a public repository are public. Debug is needed to diagnose failures, with a test account. | — |
| D-27 | 2026-12-09 | **The scheduled workflow (every six hours) is only a backstop:** it claims a run the website queued but could not dispatch, and never starts a new one. The daily refresh comes from the Worker's Cron Trigger at each user's morning hour. | Avoids double runs and spending Gemini quota twice. | — |
| D-28 | 2026-12-09 | **Outdated forks are stopped by `min_job_version`.** Migrations run only from the owner's machine (`python -m jobs.admin migrate`); a fork that is too old marks its run "Update your fork (Sync fork)". | Forks lag behind upstream and must not write data they do not understand. | — |
| D-29 | 2026-12-09 | **Actions are pinned to commit SHAs;** workflows have `permissions: contents: read`; `ci.yml` uses no secrets. | GitHub's hardening guidance. | — |

## Data and tenancy

| ID | Date | Decision | Why | Revisit when |
| --- | --- | --- | --- | --- |
| D-30 | 2026-12-09 | **One control database plus one workspace database per user,** in Turso group `briefing` at `aws-ap-south-1` (Mumbai). | Keeps the engine's schema intact, and a runner's database token opens only its own database. Mumbai is closest to the owner; the job is not latency-sensitive (D-33). | If the tenancy model fails, or users are far from Mumbai. |
| D-31 | 2026-12-09 | **The Worker holds a group token** (all workspace databases) and the **Turso platform token** (to create databases and mint per-database tokens at sign-up). | Self-service provisioning for invited users. Both are Worker-only secrets. | Production: Turso's platform API on a paid plan, narrower credentials. |
| D-32 | 2026-12-09 | **The owner's workspace is keyed by the work email** from `config.yaml`, and was imported from the local `workspace.db` (2,978 items, 41 transcripts, 19 tasks). Signing in with another allowlisted account creates a separate, empty user. | The data belongs to the work Google account. | — |
| D-33 | 2026-12-09 | **The job runs the unchanged local engine on a SQLite copy** of the workspace, then writes back only changed rows with a per-column three-way merge. It talks to Turso over HTTP with the standard library (`jobs/hrana.py`), with no database driver. | Reuses the engine and its 144 tests as-is, and avoids per-statement network latency. Known gaps in the write-back are listed under open findings. | — |
| D-34 | 2026-12-09 | **Task IDs stay `T-001` style.** The website allocates them from the same counter; a collision with a run's new task is resolved by renumbering the run's task. Counters only move forward. | The engine and page parser require `T-` IDs. | — |
| D-35 | 2026-12-09 | **A second synthetic user,** `second-user@example.com`, is kept in production for isolation checks. | The plan's acceptance tests need two users; no second GitHub account is needed. | Remove before real users if it causes confusion. |

## Website, sign-in and keys

| ID | Date | Decision | Why | Revisit when |
| --- | --- | --- | --- | --- |
| D-40 | 2026-12-09 | **Every `config.yaml` setting moved to the website,** validated by one shared schema (`schema/settings.json`) on the website and again by the job. Machine paths, auth files and environment variable names are not settings. | Users configure everything in one place. | — |
| D-41 | 2026-12-09 | **Provider secrets live in the runner repository, not on the website:** the GitHub data token, the Jira token and the Gemini key. The website cannot list GitHub repositories or Jira projects live, so each run saves what its tokens can see as discovered options. | The website never stores those credentials. | Production: OAuth apps and server-side credentials. |
| D-42 | 2026-12-09 | **Google uses a token broker:** the Worker keeps the sealed refresh token and gives the job short-lived access tokens for its job key. | Google's client secret and refresh tokens never leave the Worker. | — |
| D-43 | 2026-12-09 | **The Google identity is read from the ID token returned by Google's token endpoint over TLS,** checking `aud` and `iss` without verifying the signature. | Permitted by OpenID Connect Core 3.1.3.7 for tokens received directly from the token endpoint. | — |
| D-44 | 2026-12-09 | **Sessions:** a random token in an HttpOnly, Secure, SameSite=Lax cookie, stored hashed, 30 days. **CSRF:** state-changing requests need `X-Requested-With: briefing`, which a cross-site page cannot send without a CORS preflight the Worker never allows. | Simple and sufficient for a same-origin app. | — |
| D-45 | 2026-12-09 | **Bot access is one MCP URL with a bearer key** in the Authorization header, never the URL. Keys and job keys are stored hashed and revealed once. The owner said a bearer header is fine for the "Dot" client, so no MCP OAuth was built. | The MCP spec makes authorization optional and forbids tokens in query strings. | If a client needs MCP OAuth. |
| D-46 | 2026-12-09 | **Stale edits return 409 with the latest values;** omitted fields are kept and null clears a date; a website title edit sets the personal title, which the engine keeps. | The plan's edit contract. | — |
| D-47 | 2026-12-09 | **A planned date for today or earlier raises a task to Today;** a stronger Now reason is kept; a future plan never hides an earlier deadline. Every top-three item gets a readable reason. Ranking otherwise matches Python exactly (170 fixtures). | The plan's ranking rules. | — |

## Features added after the first build

| ID | Date | Decision | Why | Revisit when |
| --- | --- | --- | --- | --- |
| D-50 | 2026-12-09 | **Pre-fill (backfill):** a user's first refresh reads back `collector.initial_backfill_days` (default 30, up to 90, 0 = off). **Backfill now**, the bot's `request_refresh`, and the workflow's `backfill_days` input do it on demand. | The owner asked for the hosted equivalent of `app.py backfill`. | — |
| D-51 | 2026-12-09 | **An "info" category:** a fifth chat role and an fyi note type (`I-` IDs) for knowledge to keep up with that may need action later but is never a task unless the user is named. Security advisories about tools the user's projects use become info notes instead of being ignored. Info notes stay until dismissed; announcements and learning notes show for `ranking.fyi_days`. | The owner asked for it. | — |
| D-52 | 2026-12-09 | **A model outage after retries finishes the run as "partial",** keeping synced data and leaving AI work pending. | A Gemini 503 had failed a run whose data was already saved. | — |
| D-53 | 2026-12-09 | **Queued runs expire after 12 hours,** and the morning schedule skips users without a runner repository. | A scheduled run for a user without a runner waited in the queue forever and blocked refreshes. | — |

## Owner's environment

| ID | Date | Decision | Why | Revisit when |
| --- | --- | --- | --- | --- |
| D-60 | 2026-12-09 | **Credentials live in the git-ignored `.env`,** including `WORKER_APP_KEY`, the Worker's encryption key. Losing it makes every sealed Google and dispatch token unreadable. `.dev.vars` holds local Worker secrets for `wrangler dev`. | The owner chose `.env` as the place for keys. | — |
| D-61 | 2026-12-09 | **Deploys are manual** from the owner's machine (`npm run deploy`, `python -m jobs.admin migrate`); no deploy credentials are stored in GitHub. | Fewer secrets in the public repository. | — |
| D-62 | 2026-12-09 | **`gh auth setup-git` was run,** so git pushes to GitHub use the `gh` login. | Pushing failed through the Windows credential dialog. | — |

## Open findings (not decisions)

These came from a code review on 9 December 2026 and are confirmed bugs or gaps. They are **not** deliberate. Move one to a decision only if the owner chooses to accept it.

| ID | Finding | Severity | Status |
| --- | --- | --- | --- |
| F-01 | A checkpoint can overwrite a website edit made between the job's read and its write. | High | Open |
| F-02 | An interrupted checkpoint can mark inputs processed before their task is saved. | High | Open |
| F-03 | An expired job keeps its claim generation and can still write, or mark a failed run succeeded. | High | Open |
| F-04 | A backlog larger than the day's model allowance makes no AI progress (whole-backlog preflight). | High | Open |
| F-05 | The Jira token is sent to whatever site the website settings name; the runner does not pin it. | High | Open |
| F-06 | With every Google source off, Connect requests every Google scope, despite what the UI says. | Medium | Open |
| F-07 | Renaming a PR can reopen a completed review (engine's `closed_token` rule, flagged in the plan). | Medium | Open, predates the hosted build |
| F-08 | Connecting a different Google account reuses the previous account's Gmail cursor and cache. | Medium | Open |
| F-09 | A rejected chunk or failed transcript can leave work pending while AI reports "ok". | Medium | Open |
| F-10 | Discovery ignores the GitHub and Jira on/off switches, and stale options are never removed. | Medium | Open |
| F-11 | Database-token reveals mint non-expiring tokens with no single-token revocation. | Medium | Open |
| F-12 | A stale Settings tab could save one account's settings into another after switching accounts. | Low | Open |
