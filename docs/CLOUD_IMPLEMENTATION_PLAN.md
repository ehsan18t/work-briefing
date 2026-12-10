# Cloud work briefing: proof-of-concept plan

> **Historical build plan:** This document records the original hosted proof-of-concept plan from December 2026. For the up-to-date system specification and setup guides (including project bindings, personal/work scopes, live calendar sync, Telegram bot, and MCP tools), see **[Architecture & Specification](ARCHITECTURE.md)**, **[Self-Hosting & Deployment Setup](CREDENTIALS_SETUP.md)**, **[User & GitHub Actions Runner Setup](RUNNER_SETUP.md)**, and **[Telegram Bot & MCP Setup](TELEGRAM_AND_MCP.md)**.

**Goal.** With the laptop off, a new work request appears in the brief, the user moves it to Friday on the website, completes it through the bot, and the next refresh remembers both decisions. Someone who uses only the website can do the whole workflow there.

**Scope: a free-tier proof of concept.** This is a real hosted demo built only on free tiers:

- **Cloudflare Workers** hosts the website, API and MCP endpoint.
- **Turso** holds the data.
- **GitHub Actions** runs the collector. The owner's collector runs in the project repository itself. Anyone else who wants to try the demo forks the repository and runs it under their own GitHub account, with their own secrets.

The shared Turso and Workers free tiers cap the demo at a few users. Opening it to the public means moving to separate, paid infrastructure. That work is listed in [Production, later](#production-later) and is out of scope here. The [earlier rebuild plan](PLAN.md) describes the Python briefing engine.

**Terms used here.** A user's **runner repository** is the repository whose Actions run that user's collector: the project repository for the owner, a fork for anyone else.

**Quick links**

[Feasibility review](#feasibility-review-9-december-2026) · [Owner decisions](#owner-decisions-before-phase-1) · [Decision guide](#decision-guide) · [Collector on GitHub Actions](#collector-on-github-actions) · [Credentials](#credentials-the-system-needs) · [Settings](#settings-moved-from-configyaml) · [Free-tier limits](#free-tier-limits-and-capacity) · [Delivery phases](#7-delivery-sequence-and-acceptance) · [Toolchain](#toolchain-and-commit-checks) · [Production, later](#production-later)

## Feasibility review, 9 December 2026

Every factual claim in the previous revision was checked against the repository and the linked provider pages on 9 December 2026. Most held. The table lists the findings that affect the design and how the proof of concept handles each one.

| Finding | Evidence | Handling in the proof of concept |
| --- | --- | --- |
| **GitHub's terms restrict Actions to building and testing software.** | GitHub-hosted runners should not be used for "any other activity unrelated to the production, testing, deployment, or publication of the software project". The terms allow Actions "to develop and test your application(s)". Misuse may lead to "termination of jobs, restrictions in your ability to use GitHub Actions". [Actions terms](https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features#actions) | **Accepted for the demo.** Each person's collector runs under their own GitHub account, so any restriction falls on that account. Use personal accounts, not work accounts. Production moves to separate infrastructure. |
| **The repository holds private workplace data, and the demo needs a public repository.** | `config.yaml` is tracked in 3 commits. It holds the owner's work email, employer, client GitHub repos, Jira site and Chat space names. `docs/BRIEFING_MOCKUPS.md` names a client, colleagues, tickets and PRs. No secrets file was ever committed (checked with `git log --all --name-only`). Standard runners are free only in public repositories, and "Public repository forks are public". [About forks](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/about-forks) | **Before publishing:** move every configurable value into [website settings](#settings-moved-from-configyaml), commit a placeholder `config.example.yaml` for local use, ignore the real `config.yaml`, scrub the mockups, and publish a fresh history. Actions logs are public, so [logging](#collector-on-github-actions) is quiet by default. |
| **Testing-mode Google grants expire after 7 days, which breaks laptop-off refresh.** | Testing-status external apps get "a refresh token expiring in 7 days", unless only name, email and profile are requested. `gmail.readonly`, `drive.readonly` and `chat.messages.readonly` are restricted scopes. Verification is not required for an app "used by only a few users, all of whom are known personally to you". [OAuth overview](https://developers.google.com/identity/protocols/oauth2) · [Restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) | Publish the OAuth app **In production** without verification, under the personal-use exemption. |
| **Free-tier Gemini content may be used by Google.** | The Gemini terms say unpaid-service content is used to "improve, and develop Google products", and "Do not submit sensitive, confidential, or personal information to the Unpaid Services." [Gemini terms](https://aistudio.google.com/docs/terms) · [Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy) | **Each user's choice for the demo.** Every user brings their own key. Prompt-injection handling stays, because it is a correctness issue too. Production uses paid keys. |

**Also corrected or added.**

- **Google API billing tiers.** Standard and Scaled tiers launched on 24 November 2026, with enforcement from 1 April 2027. Standard Tier throttles requests, "never produces a charge", and needs no billing account. [Usage tiers](https://developers.google.com/workspace/guides/quota-usage-tiers)
- **Turso drivers and tokens.** The TypeScript reference recommends `@tursodatabase/serverless` for edge runtimes; Cloudflare's tutorial uses `@libsql/client/web`. For Python, use `turso_serverless` for Turso-engine databases or `libsql` for libSQL databases. A token can be scoped to "one database", or to every database in a group, with optional read-only access and expiry. [Python quickstart](https://docs.turso.tech/sdk/python/quickstart) · [Database tokens](https://docs.turso.tech/cli/db/tokens/create) · [Group tokens](https://docs.turso.tech/cli/group/tokens/create)
- **Database tenancy.** One control database plus one database per user replaces owner-scoping about 56 direct `execute` call sites across 11 modules. It also keeps a runner repository's secrets limited to its own user (see [tenancy](#database-tenancy-decision)).
- **Workflow dispatch.** A fine-grained token needs the Actions repository permission with write access. The endpoint responds 200 with `workflow_run_id`. [Fine-grained permissions](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) · [Workflow dispatch](https://docs.github.com/en/rest/actions/workflows#create-a-workflow-dispatch-event)
- **Forks.** "When a public repository is forked, scheduled workflows are disabled by default." A fork updates from upstream with **Sync fork**. [Enabling workflows](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-workflow-runs/disabling-and-enabling-a-workflow) · [Syncing a fork](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/syncing-a-fork)
- **Point-in-time restore** creates a new database that counts toward the database quota. [Turso PITR](https://docs.turso.tech/features/point-in-time-recovery)
- **Worker types.** Cloudflare recommends `wrangler types`. [Workers TypeScript](https://developers.cloudflare.com/workers/languages/typescript/)
- **Actions hardening.** GitHub says a dependency lockfile "supersedes SHA pinning". [Secure use](https://docs.github.com/en/actions/reference/security/secure-use)
- **TanStack routing.** TanStack says "Code-based routing is not recommended for most applications". The plan keeps it for a handful of routes. [Code-based routing](https://tanstack.com/router/latest/docs/framework/react/routing/code-based-routing)

**Verified as written.**

- **Repository.** 144 tests passed on a fresh Python 3.13 venv. The checkout's own `.venv` (Python 3.15) has no packages installed. The owner inventory matched: 2,978 raw items, 41 transcripts, 19 tasks, 5 sync-state rows, 24 patch-log rows, and no `kind` column. These code behaviors also matched the plan's descriptions:
  - the Jira early return
  - the GitHub fingerprint
  - the `closed_token` reopen rule
  - empty ranking reasons
  - printed titles and errors
  - the file-based model counter
  - the desktop OAuth flow
  - the whole-database restore
- **Toolchain.** Every npm pin matches the registry's dist-tags. Biome's `linter.rules.preset` is the current key. Mantine dates styles load after core styles, and `dayjs` is required.
- **Provider limits.** Every Turso, Workers, D1, Google, GitHub, Jira, Gemini, Upstash, Atlas and Vercel figure in the previous tables matched the provider pages.

## Owner decisions before phase 1

| Decision | Recommendation | Needed by |
| --- | --- | --- |
| Sanitize history and publish the repository | Required for free runners (see review) | Phase 0 |
| Which GitHub account owns the repository | A personal account, not the work account | Phase 0 |
| Employer approval to process work data on these services | The owner's call; this plan cannot establish it | Before real data leaves the laptop (phase 3) |
| Whether the owner's Workspace admin allows the new web OAuth client | Check in phase 1; the local desktop client works today | Phase 1 |

## Start here in a fresh checkout

**Build status, 9 December 2026.** Phases 0 to 5 are built and deployed at https://work-briefing.ahsan-khan.workers.dev. Deliberate choices are recorded in the [decision log](DECISIONS.md); check it before treating something as a bug. See [Build log](#build-log-9-december-2026) for what was verified live, how the build departs from this plan, and what needs the owner. Older status text below describes the plan as written before the build. Use this plan for hosted behavior, the [current architecture](ARCHITECTURE.md) for domain rules, and the [README](../README.md) for local entry points.

1. Create a fresh Python 3.13 environment, install `requirements.txt`, and run `python -m unittest discover -s tests` from the repository root. Expect 144 passing tests. Start with these:
   - the fixture builders in [test_briefing.py](../tests/test_briefing.py)
   - the fake-model `Run` and legacy `Upgrade` cases in [test_regressions.py](../tests/test_regressions.py)
   - [test_about.py](../tests/test_about.py)

   Running `app.py auto` against the owner's workspace performs a real refresh.
2. Set up [the toolchain and commit checks](#toolchain-and-commit-checks) in phase 0. Then build the first local slice. It has two synthetic accounts with one manual task each, a Worker handler, a control database and two workspace databases. Exercise a browser edit, a bot read, a cross-account lookup and key rotation.
3. Treat the behaviors in sections 1–7 as agreed. Names and file layout are proposed defaults. Update this file with completed phases, test commands and outstanding live checks.
4. Before building, check every credential listed in [CREDENTIALS_SETUP.md](CREDENTIALS_SETUP.md) with a read-only call, and report anything missing.
5. Local development uses provider fixtures, temporary SQLite files and a fake Gemini client. Hosted checks need Turso databases, a deployed Worker, the owner's repository with the refresh workflow, the intended MCP client and a registered Google OAuth callback. No second GitHub account is needed.

## Decision guide

| Decision | Why it fits the proof of concept | When to revisit |
| --- | --- | --- |
| Turso: a control database plus one workspace database per user | Keeps the existing schema nearly intact. Each runner repository holds a token for its own database only, so isolation does not depend on application code. Free allows 100 databases. | Revert to one shared database only if the spike fails. That would also need a Worker data API for runners, because a runner could not hold a shared-database token. |
| Cloudflare Workers serves the UI, web API, Google callback and MCP, brokers Google access tokens, and dispatches refreshes | One HTTPS origin for both interfaces. Static assets are free. A Cron Trigger (5 per account on Free) handles the daily schedule. | Profile CPU against the 10 ms Free limit. |
| Each user's runner repository runs the collector on GitHub Actions | Free: standard runners are free in public repositories. Runs the existing Python engine unchanged. Compute and terms risk sit with each person's own account. | Production moves to separate infrastructure. |
| The collector's own credentials live in the runner repository's secrets, like today's `.env` | The GitHub token, Jira token and Gemini key belong to the user. The website never stores them, and the connectors keep reading environment variables as they do now. | Production stores credentials server-side, behind OAuth apps. |
| All other configuration lives in website settings | Users configure everything in one place. The job builds the same `config` dictionary the CLI builds from `config.yaml` today. | — |
| Google access through a Worker token broker | Google's client secret and the users' refresh tokens never leave the Worker. A runner gets only short-lived access tokens for its own user. | — |
| Incremental refresh with personal overrides | A bot can complete a task during a refresh. Revisions catch competing edits. | Test replay, mid-run edits and missed events. |
| One MCP URL, one bearer key per user | The browser and a bot use the same operations. The MCP spec makes authorization optional and forbids tokens in query strings. [MCP authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) | Test bearer-header support in the intended client. |
| React, Mantine, Vite, TanStack Router and Query | Covers the controls, typed routes and fresh data after edits. The browser fixture exercised this stack. | Repeat the task-editing fixture after upgrades. |
| Pinned TypeScript, Biome in CI, Lefthook on staged code | Fast feedback that protects the shared task contract. | Recheck pins in [toolchain](#toolchain-and-commit-checks). |

### Collector on GitHub Actions

**One-time setup** (published as `docs/RUNNER_SETUP.md`):

1. Sign in on the website with Google and connect Google sources. The website shows the user's **job key** and **workspace database URL and token** once. The owner creates the database token with `turso db tokens create <database>`, which scopes it to that one database.
2. Choose a runner repository:
   - **The owner uses the project repository itself.** Its workflows are enabled like any repository's.
   - **Anyone else forks it** with their own GitHub account. If GitHub shows workflows as disabled in the fork's Actions tab, enable them there. This is a one-time manual step that the upstream repository cannot do for a fork.
3. Add the runner repository's Actions secrets:
   - `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`
   - `BRIEFING_JOB_KEY`
   - `BRIEFING_API_URL`
   - optionally `BRIEFING_GITHUB_TOKEN` ([GitHub data token](#github-data-token)), `JIRA_API_TOKEN` and `GEMINI_API_KEY`
4. Create a **fine-grained dispatch token**. Resource owner: your own account. Repository access: only the runner repository. Permission: Actions, read and write. Set an expiry. Paste it on the website with the runner repository's `owner/repo`. The Worker stores it encrypted and tests it by reading the repository's `refresh.yml` workflow.
5. Press **Refresh now** and watch the first run.

**How a refresh starts.**

1. "Refresh now", the bot's refresh tool, or the Worker's 15-minute Cron Trigger (for users whose local morning has passed) inserts a queued run in the user's workspace database. If the user already has an active run, the request returns that run's ID instead.
2. The Worker immediately dispatches `refresh.yml` on the runner repository's default branch, using that user's dispatch token. The inputs are the opaque run ID and `debug` (normally `false`). GitHub returns `workflow_run_id`, which is stored for status and a log link.
3. The job claims the run in its workspace database. Settings come from that database and secrets from the runner repository, never from inputs.
4. **Running it by hand also works.** In GitHub's **Run workflow** form, leaving the run ID empty makes the job create and claim a run for its own user.
5. A failed dispatch, for example from an expired token, leaves the run queued. The website shows "Reconnect your runner repository". If the optional backstop schedule is enabled, it claims the run within 6 hours.

**Rules for `refresh.yml`.**

- **Triggers.** Only `workflow_dispatch` and `schedule`. No `pull_request` trigger.
- **Permissions.** Set `permissions: contents: read`.
- **Concurrency.** Use a `concurrency` group, so two refreshes in one repository never overlap.
- **Steps.** Check out the code, set up Python 3.13, install `requirements.txt` with caching, then run `python -m jobs.refresh`.
- **Version check.** The job compares its code version with the minimum the workspace database requires. A fork that is too old marks the run "Update your fork (Sync fork)" and exits. Migrations run only from the owner's deploy step.

**Logging: quiet by default, debug on request.** Actions logs in a public repository are public.

- **Quiet mode (the default).** The job prints only allowlisted fields: run ID, stage, provider, counts, duration and error category. It catches every exception at the top level and prints only its category. It uploads no artifacts and caches only dependencies.
- **Debug mode.** Debug mode is a workflow input, `debug`, which defaults to `false`. It applies to that run only and never sticks. The website offers **Run once with debug logs** behind a warning that the run's log will be public. GitHub's own **Run workflow** form shows the same input. In debug mode the job prints titles, provider errors and tracebacks. The run is marked "debug" on the website.
- **Use debug mode with a test account.** Reproduce a failure against synthetic or test data, not real work data.
- **Tests.** Fixtures with sentinel text show that quiet mode prints none of it, crashes included. They also show that debug mode prints it.

**Speed.** A manual refresh starts as soon as GitHub assigns a runner. Phase 1 measures the delay from dispatch to first step, and the length of a full run.

**What a runner repository can reach.** Its owner can read every secret in it, through their own workflow. Each secret is limited to that user's data:

- The database token opens only their workspace database.
- The job key unlocks only their Google access tokens.
- The other credentials are their own.

### Credentials the system needs

| Purpose | Credential | Where it lives | Scope |
| --- | --- | --- | --- |
| Start a user's refresh | Fine-grained token: Actions read/write on that user's runner repository only | Encrypted in the control database (Worker key) | One repository |
| Job → own database | Turso token for one database (`turso db tokens create <db>`) | Runner repository's Actions secrets | One workspace database |
| Job → Google | Short-lived access token from the Worker broker, authorized by the job key | Job key in the runner's secrets; only its hash in the control database | One user's Google grant |
| Collect GitHub, Jira; call Gemini | The user's own GitHub data token, Jira API token and Gemini key | Runner repository's Actions secrets | Whatever the user granted |
| Website → all databases | Turso group token | Worker secret | All databases (Worker only) |
| Encrypt dispatch tokens and Google refresh tokens | Application encryption key | Worker secret | Worker only |
| Google sign-in and refresh | Google OAuth client ID and secret | Worker secret | Worker only |
| PR checks | GitHub's automatic `GITHUB_TOKEN`, created "at the start of each workflow job" and expiring "when the job finishes" | Created by GitHub | Set `contents: read`. [GITHUB_TOKEN](https://docs.github.com/en/actions/concepts/security/github_token) |
| Deploys | None stored | The owner's `wrangler` and `turso` logins | Keep demo deploys manual. |

### Database tenancy decision

- **Control database (Worker only).** Holds users (Google subject → user ID → workspace database), sessions, bot-key and job-key hashes, and each user's runner repository with their encrypted dispatch token.
- **Workspace database per user (Worker and that user's runner).** Holds the existing tables (`tasks`, `raw_items`, `transcripts`, `batches`, `notes`, `details`, `pages`, `sync_state`), plus:
  - [settings](#settings-moved-from-configyaml)
  - discovered options
  - personal overrides and history
  - runs with claim generations and GitHub run IDs
  - the Google connection (encrypted refresh token, scopes, connection generation)
  - per-source status
  - model usage
  - the minimum job version

**Phase 1 spike, pass criteria.**

1. The Worker opens any workspace database through a group token. A database-scoped token opens only its own database and fails on another. No second GitHub account is needed: create two databases and try each token on both.
2. The Python job reads and writes a workspace database through the chosen driver, and the existing tests run against it. Measure a no-change refresh on a copy of the owner's database.
3. A migration runner updates every workspace database and records each version.
4. Restoring one user's database leaves the others untouched.

### Free-tier limits and capacity

Provider documentation checked **9 December 2026**. **Capacity statement:** Actions compute scales with users, because each person runs on their own account. The shared Turso and Workers free tiers are the real cap, which keeps this a demo for a few users.

| Service | Limits relevant to the demo | What counts here |
| --- | --- | --- |
| Turso Free (shared) | 500 million rows read/month, 10 million rows written/month, 5 GB, 100 databases, 1-day restore | Uncommitted rows still count as writes. Unindexed queries count every row scanned. Over-quota queries fail with `BLOCKED`. [Pricing](https://turso.tech/pricing) · [Row accounting](https://docs.turso.tech/help/usage-and-billing) |
| Cloudflare Workers Free (shared) | 100,000 requests/day, 10 ms CPU and 50 subrequests per invocation, 5 Cron Triggers, 20,000 static files | Static asset requests are free. Broker calls, settings pickers, status polls and dispatches count as requests. Waiting on Google or GitHub is I/O, not CPU. [Limits](https://developers.cloudflare.com/workers/platform/limits/) |
| GitHub Actions (each runner repository) | Standard runners are free in public repositories. A job can run for up to 6 hours. GitHub Free allows 20 concurrent jobs per account. | Billed to "the repository owner". Scheduled workflows in a public repository are disabled after 60 days without repository activity, which matters only for the optional backstop. [Billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) · [Limits](https://docs.github.com/en/actions/reference/limits) |

**Alternatives considered.**

- **A private repository from Use this template.** Its visibility can be private, but it has "unrelated histories" and cannot use Sync fork, and it consumes the owner's included minutes. Use it only for someone who needs private logs. [Template repositories](https://docs.github.com/en/repositories/creating-and-managing-repositories/creating-a-repository-from-a-template)
- **Google Cloud Run Jobs.** Free within its tier, but a billing account is required.
- **Cloudflare Workflows (Free).** Requires a TypeScript rewrite, within 10 ms of CPU per step and 50 outside requests per run.
- **D1, MongoDB Atlas, Vercel Hobby, Upstash Redis.** Rejected for fewer free databases, a non-relational model, daily-only cron, or a second credential store.

**Measure in phase 1.** Record rows read and written, storage, Worker requests and CPU, Actions minutes per run, and provider and Gemini requests. Do this for the owner's import, an ordinary refresh and a no-change refresh.

### Integration quotas

| API | Published limits | Refresh behavior |
| --- | --- | --- |
| Gmail, Calendar, Drive | Per minute, project / user: Gmail 1,200,000 / 6,000 quota units; Calendar 10,000 / 600 requests; Drive 1,000,000 / 325,000 quota units. Standard Tier throttles and never bills. [Gmail](https://developers.google.com/workspace/gmail/api/guides/quotas) · [Calendar](https://developers.google.com/workspace/calendar/api/guides/quotas) · [Drive](https://developers.google.com/workspace/drive/api/guides/quotas) | All users share the project quota of one OAuth client. Pace by method cost and back off on quota responses. |
| Google Chat and Docs | Chat: 3,000 reads/minute per project, 15 reads/second per space. Docs: 3,000 reads/minute per project, 300 per user. [Chat](https://developers.google.com/workspace/chat/limits) · [Docs](https://developers.google.com/workspace/docs/api/limits) | Limit concurrent reads in a busy space. |
| GitHub REST | 5,000 requests/hour per user, shared with the user's other tools. [REST limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) | Respect remaining-quota and retry headers. |
| Jira Cloud (API token) | API-token traffic is not under Atlassian's points pool; burst limits still apply. [Jira limits](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/) | Back off on 429. |
| Gemini | Per project, varying by model and tier, reset at midnight Pacific. [Rate limits](https://aistudio.google.com/docs/rate-limits) | Each user's own key and quota. Leave unfinished AI work pending. |

## 1. What runs where

| Component | Responsibility |
| --- | --- |
| Cloudflare Worker | Serves the UI and settings. Handles Google sign-in and the Google connection. Provides the web API and MCP. Brokers Google access tokens. Queues and dispatches refreshes, runs the Cron Trigger, and reports run status. |
| Turso | The control database (Worker only) and one workspace database per user. |
| Each user's runner repository (`refresh.yml`) | Runs the Python collection and extraction for its own user. Runners are disposable; checkpoints and results live in that user's workspace database. |
| Project repository (`ci.yml`) | PR checks with synthetic fixtures and no secrets. |
| Google, GitHub, Jira, Gemini | Read what each user authorized. |

## 2. Reuse and changes in this repository

| Existing implementation | Reuse | Change for hosting |
| --- | --- | --- |
| [CLI orchestration](../app.py) | Source ordering, sync completeness, model preflight, transcripts, extraction, review | Add `jobs/refresh.py`. It claims or creates a run, checks its version, builds `config` from settings, reports per-source outcomes, and logs in quiet or debug mode. `load_config` stays for the local CLI. |
| [Google auth](../connectors/auth.py) | API clients | Replace `InstalledAppFlow` and `token.json` with credentials whose access token comes from the broker. Refreshing calls the broker again. |
| [GitHub](../connectors/github.py), [Jira](../connectors/jira.py), [LLM client](../core/llm.py) | Collection, retries, source IDs, model calls | Keep reading tokens and keys from environment variables, now supplied by the runner's secrets. Record discovered repositories, Jira projects and statuses. Fine-grained GitHub tokens cannot call the Checks API; `_my_pr_health` keeps treating that as unknown CI state. |
| [Database](../core/db.py), [grouping](../core/groups.py), [context](../core/about.py) | Schema, identity, change detection, batching | Add versioned migrations and a Turso connection factory. Batch per-row round trips in hot loops (for example the per-source `SELECT` in `_migrate_tasks`). Keep transactions short. |
| [Structured tasks](../core/structured.py), [extraction](../core/extract.py), [review](../core/review.py), [transcripts](../core/transcripts.py) | Deterministic tracking, validation, caching | Protect user decisions from stale results. Narrow the reopen rule. Treat source text as untrusted model input. Store transcripts in the database instead of `storage` paths. |
| [Ranking](../core/ranking.py), [page](../core/page.py), [time](../core/localtime.py) | Tiers, reasons, links | Port ranking to the Worker with the same settings, and verify it against Python fixtures. Fill the empty reasons. |
| [Models](../core/models.py), [defaults](../config.yaml) | Profiles, budgets, pacing, validation | Move the `llm_usage.json` counter into the workspace database. `load_model` and `load_profile` validate the settings-built `config` unchanged. |
| [Tests](../tests) | Behavior and regressions | Run against the Turso driver. Add tests for settings-to-config parity, isolation, stale edits, revocation, interrupted runs, outdated forks, quiet and debug logs, and legacy import. |

## 3. Data ownership and edit rules

Derive the user only from a verified session, an MCP key, or a job key. Never accept a database name or user ID from a request.

| Data | Writer and behavior |
| --- | --- |
| Source title, deadline, provider state, evidence, links | The collector updates these when the source changes. |
| Personal title, planned date, notes, manual status | Web and MCP actions update these immediately. Manual tasks need no source or key. |
| Effective task in the brief | Prefer the personal title, and show both the deadline and the plan. A plan due today or earlier raises a task to Today; a stronger Now reason is preserved. A future plan cannot hide an earlier deadline. Every top-three item has a readable reason. |
| Completion and renewed requests | Replays, description changes and retries preserve closure. A genuinely renewed obligation can resurface once, with evidence. |
| Concurrent edits | Patch only submitted fields. A stale revision returns the current values. |

## 4. Accounts, integrations and keys

- **Google.** Publish the OAuth app **In production**, unverified, under the personal-use exemption. Verify identity, bind to Google's stable subject, record the granted scopes, and request offline access. The refresh token "is only returned on the first authorization", so handle a missing one and test reconnecting. Google allows 100 refresh tokens per account per client, and unused tokens expire after six months. [Offline access](https://developers.google.com/identity/protocols/oauth2/web-server#offline)
- **Google token broker.** `POST /api/job/google-token` takes the job key in the authorization header. The Worker hashes the key, finds the user, checks the connection generation, and refreshes with Google. It returns an access token, its expiry and the generation, never the refresh token. A disconnected account returns "needs reconnection".
- **Runner connection.** The user pastes their runner repository's `owner/repo` and dispatch token. The Worker tests the token, warns before the recorded expiry, and shows "Reconnect your runner repository" when a dispatch returns 401 or 404.
- **GitHub, Jira, Gemini secrets** live in the runner repository. The website shows each source's last result from the job: success, needs reconnection, or not configured.
- **Browser sessions.** Random opaque session in a Secure, HttpOnly cookie, stored as a hash. CSRF protection on state changes; revoked on logout.
- **Bot access.** One HTTPS MCP URL. Each user has one high-entropy bearer key, revealed once and stored as a hash. It travels in the authorization header, never the URL. Rotation takes effect on the next request. Confirm the intended Dot client supports custom bearer headers.
- **Job key.** One per user, revealed once, stored as a hash. Rotating it stops the old secret from reaching Google until the user updates it.
- **Prompt injection.** Source messages are untrusted input. Keep strict reply validation. Model output never triggers provider writes or settings changes.

### Settings moved from config.yaml

**Can every setting move to the website? Yes.** The CLI loads `config.yaml` once, in `load_config` ([app.py:55](../app.py)), and passes the resulting `config` dictionary to every connector and core module. The hosted job builds the same dictionary from the user's saved settings and passes it to the same code, so connectors and core logic need almost no changes. The local CLI keeps reading `config.yaml`, copied from the committed `config.example.yaml`.

| `config.yaml` section | On the website | Notes |
| --- | --- | --- |
| `user`: name, aliases, email, timezone | **Profile** | The timezone also drives the morning schedule. The email is used to match messages addressed to the user, and as the Jira login email. |
| `projects`: name, shorthand | **Projects** list | Feeds repository and Jira project mapping. |
| `gmail`: enabled, exclude query, ignored senders, max body characters, units per minute | **Sources → Gmail** | |
| `calendar`: enabled, calendar IDs, lookback and lookahead days | **Sources → Calendar** | Calendar picker listed live by the Worker with the user's Google grant. |
| `chat`: enabled, DMs, group chats, the five channel roles (work, general, announcement, info, learning), name overrides, thread context | **Sources → Chat** | Space picker listed live by the Worker. This replaces `app.py list-spaces`. |
| `drive_transcripts`: enabled, calendar attachments, folder IDs, title and exclude keywords, minimum characters | **Sources → Meeting notes** | Folder picker listed live by the Worker. |
| `github`: enabled, username, lookback, review checks, repositories with project | **Sources → GitHub** | The token lives in the runner, so the website cannot list repositories live. Each run saves the repositories the token can see as **discovered options**, which become a picker. Typed entries are validated on the next run. |
| `jira`: enabled, site URL, email, project keys, handed-off statuses, lookback | **Sources → Jira** | Projects and statuses become discovered options in the same way. |
| `llm`: profile, profiles, models (ID, thinking, limits, chunk sizes), validation retries | **Model** (defaults plus advanced) | Gemini only. The key is always the runner's `GEMINI_API_KEY`. |
| `ranking`: tier sizes and day thresholds | **Brief → Advanced** | |
| `storage.completed_history_days` | **Brief** | |
| Other `storage` paths, `auth` files and scopes, `*_env` names | Not settings | Machine paths become fixed temporary directories on the runner. Scopes follow the Google sources the user enables. Environment variable names are fixed. |

**Rules.**

- **Validation.** The website validates every field against one shared schema, which also produces the defaults. The job validates again before building `config`.
- **Versioning.** A settings change is versioned and takes effect on the next run.
- **Import.** During the owner's migration, the real `config.yaml` is imported into settings once. After that it stays only on the owner's machine, ignored by git.

### GitHub data token

This is the token the collector uses to read the client's PRs. It is separate from the dispatch token, which belongs to a different resource owner. Verified on 9 December 2026: the owner's existing classic token reached every repository the account can access, and every collector endpoint returned 200 on both configured repositories. GitHub says a classic token "can access every repository that you can access".

| Token | Settings | Trade-offs |
| --- | --- | --- |
| **Fine-grained (preferred)** | Resource owner: the client organization. Selected repositories only. Read-only: Metadata, Pull requests, Issues. Expiry set. | One owner per token. The organization may require approval ("Require administrator approval" is the default); a pending token reads only public resources. No Checks API, so CI state shows as unknown. [Organization token policy](https://docs.github.com/en/organizations/managing-programmatic-access-to-your-organization/setting-a-personal-access-token-policy-for-your-organization) |
| Classic, `repo` only | If the organization blocks fine-grained tokens, or CI status is wanted | Also grants write access to every repository the account can reach. |
| Not recommended | Admin, delete, `workflow` or package scopes | Accepted without checks, but powerful if leaked. Quiet logs never print secrets, but GitHub warns that "automatic redaction is not guaranteed". |

### How a refresh gets provider access

1. **Connect once.** The Worker handles Google's callback and stores the encrypted refresh token and connection generation in the user's workspace database. GitHub, Jira and Gemini secrets go into the runner repository.
2. **Request the refresh.** See [Collector on GitHub Actions](#collector-on-github-actions).
3. **Claim it on the runner.** The job claims the run with a new claim generation.
4. **Call each provider.** Google calls use broker tokens. GitHub, Jira and Gemini use the runner's secrets.
5. **Finish or ask for reconnection.** The job commits changed data together with its checkpoint. A revoked credential marks that source for reconnection while the other sources finish. Disconnecting Google bumps the generation, so the broker refuses tokens and late commits fail.

**Hosted acceptance test, with one GitHub account.**

1. Create a second website user with a test Google account and manual tasks only.
2. Request the owner's refresh and close the browser.
3. Check that the job opens only the owner's database.
4. Check that the owner's database token fails against the second user's database, and that the owner's job key cannot get the second user's Google token.
5. Revoke the owner's Jira token mid-run. Google should finish, Jira should show reconnect, and the second user should be unchanged.
6. Search the quiet-mode log for sentinel text.

A cross-account fork is tested only when another person actually tries the demo.

## 5. Refresh, retries and cost

1. **Request a run.** Serialize runs per user with a claim, a lease and fencing. Users can keep editing.
2. **Fetch changes.** Reuse cursors or overlapping lookbacks. Commit data before advancing its checkpoint. An incomplete read never closes work based on absence.
3. **Derive tasks.** Reconcile structured sources first, then extract within the user's Gemini budget. Commit each result together with its processed marker.
4. **Publish the outcome.** Per-source last success, counts, pending AI work, and a completion, partial or failure state.
5. **Measure.** Turso rows, Worker requests, Actions minutes and Gemini requests per user.

## 6. Website and MCP

**Frontend.** React and Mantine with Vite, TanStack Router with code-based typed routes, and TanStack Query.
- Serve `dist/` with the SPA fallback (`not_found_handling = "single-page-application"`).
- Mount `MantineProvider`, `QueryClientProvider` and `RouterProvider` at the root.
- Register the router type through `declare module '@tanstack/react-router' { interface Register { router: typeof router } }`.
- Scope queries to the account, invalidate after writes, and poll during a refresh.
- Keep drafts in the form.

[Mantine with Vite](https://mantine.dev/guides/vite/) · [Worker asset routing](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/)

**Components.** Use Mantine controls directly. Import `@mantine/core/styles.css`, then `@mantine/dates/styles.css`, and install `dayjs`. Use `@mantine/form` for drafts and settings forms. Store the planned date as a local date string or null. Test on a phone. [Mantine dates](https://mantine.dev/dates/getting-started/)

**Routing and freshness.** Send `/api/*`, `/auth/*` and `/mcp` to the Worker with `run_worker_first`; confirm that wildcards work in phase 0. Return `Cache-Control: private, no-store` for authenticated data. On a 409, keep the draft and show the latest values. Clear account data on logout.

| Surface | What it must support |
| --- | --- |
| Today | Top three actions with reason, link, deadline and plan. Quick add, reschedule, complete, refresh. Run status (queued, running, finished) with a link to the run. |
| All tasks and detail | Search and filter, including completed tasks. Create, rename, edit, complete, drop, reopen. Evidence and history. |
| Settings | Profile, projects, each source, model, brief and ranking ([full list](#settings-moved-from-configyaml)). Google connection. Runner repository and dispatch token. Job key and database secret reveal. Bot key. **Run once with debug logs.** A link to the setup guide. |
| MCP tools | Brief, search/detail, add/edit/complete/drop/reopen, refresh/status, through the same Worker handlers. Settings stay on the website. |

## 7. Delivery sequence and acceptance

| Phase | Deliverable | Evidence to move on |
| --- | --- | --- |
| 0. Toolchain and publishing | Pin TypeScript, Biome and Lefthook. Add a secret-free `ci.yml`. Generate types with `wrangler types`. Add `config.example.yaml`, ignore `config.yaml`, scrub the mockups, and publish a fresh history. | The [toolchain checks](#toolchain-and-commit-checks) pass on Windows and in Linux CI. The public history contains no private data. |
| 1. Platform spikes | (a) [Tenancy spike](#database-tenancy-decision). (b) The Worker dispatches `refresh.yml` in the owner's repository with a fine-grained Actions-write token, and the job claims a run ID from its own database. Record the dispatch-to-start delay and minutes used. (c) A job gets a Google token from the broker. (d) The MCP client connects with a bearer key. (e) The web OAuth client connects the owner's work account. | Dispatch works. Scoped tokens fail on other databases. Broker tokens work. The owner's Workspace accepts the client. A no-change refresh is measured. |
| 2. Accounts, tasks, settings, web UI | Migrations, Google sign-in, sessions, task operations, ranking, Today and All tasks, the settings schema and pages. | Two users with identical source IDs stay independent. Manual tasks work with zero integrations. Stale forms conflict. Settings produce a `config` identical to the owner's `config.yaml`. |
| 3. Runner and refresh | Runner connection, secret reveal, broker, `refresh.yml` with quiet and debug modes, the version check, discovered options, per-source status, scheduled and manual runs, prompt-injection fixtures, `RUNNER_SETUP.md`. | Overlapping requests yield one run. An interrupted run resumes. Failed sources and exhausted quotas are handled. Quiet logs contain no sentinel text. |
| 4. MCP parity | MCP endpoint and bot-key controls. | Edit on the web during a refresh, complete through the bot, then check the next day's brief. After rotation, the old key fails on its next request. |
| 5. Owner migration | The import below, then switch daily collection to the owner's repository. | A laptop-off daily run succeeds within the free allowances. |

### One-time migration

1. Snapshot the local database. Re-count 2,978 raw items, 41 transcripts, 19 tasks, 5 sync-state rows and 24 patch-log rows. Run the local `_migrate_tasks` on a copy and compare: it derives `source_id`, moves non-ISO due dates into notes, and marks calendar, GitHub and Jira items as processed.
2. Import `config.yaml` into settings, and check that the settings-built `config` matches the file.
3. Import the data into the owner's workspace database. Preserve display IDs and their sequence, statuses, notes, evidence, cursors, transcript state, pending batches and model usage. Flag ambiguous legacy values.
4. Verify counts and field mappings, and rerun the import to prove it is idempotent. Run a first refresh on a copy and check for reopenings, duplicates and overwritten titles.
5. Keep the pre-cutover snapshot.

**Demo completion criterion.** The owner signs in, configures everything on the website, connects sources and receives a daily brief with the laptop off. The owner manages the same tasks through the website and a bot. A failed integration is visible. Edits survive refresh. Key rotation takes effect on the next request. A second website user cannot reach the owner's data.

## 8. Implementation contracts

Suggested layout:
- `worker/`: Worker, web assets, MCP, broker, cron, settings and task handlers.
- `schema/settings.json`: the settings schema shared by the website and the job.
- `migrations/control/` and `migrations/workspace/`: versioned SQL.
- `jobs/refresh.py`: the collector entry point.
- `.github/workflows/refresh.yml` and `ci.yml`.
- `docs/RUNNER_SETUP.md`: the setup guide.

### Toolchain and commit checks

**Compiler decision, 9 December 2026.** Pin `typescript@7.1.1-rc`. On that date the npm `rc` tag was 7.1.1-rc and `latest` was 7.0.2. Use a committed lockfile and repeat the checks below before upgrading.

**Tested versions** (all match the registry's `latest` tags on 9 December 2026):

- Node 24.14.1 and npm 11.11.0
- React and React DOM 19.3.1, `@types/react` 19.3.3, `@types/react-dom` 19.3.0
- Mantine core, hooks, form and dates 9.9.0; Day.js 1.11.23
- `@tanstack/react-router` 1.171.0; `@tanstack/react-query` 5.108.7
- Vite 8.4.2; `@vitejs/plugin-react` 6.3.1
- `@cloudflare/workers-types` 5.20261207.1
- Biome 2.6.10; Lefthook 2.3.2

Install with `npm ci --strict-peer-deps`. Generate Worker runtime types with `wrangler types`. Choose the Turso client in phase 1: `@tursodatabase/serverless` 1.4.1 or `@libsql/client/web` 0.18.0.

**Type checking.** Share the task, patch and settings types. Use separate no-emit configs for the app and the Worker. Enable `strict`, `exactOptionalPropertyTypes` and `noUncheckedIndexedAccess`. An omitted planned date preserves it; null clears it. Use `skipLibCheck: true` for the frontend only, because full declaration checking reported 44 Mantine diagnostics. Keep it false for the Worker.

| Frontend settings | 7.0.2 | 7.1.1-rc |
| --- | ---: | ---: |
| ES2024, exact optional properties, full declaration checking | 44 | 44 |
| Same, plus `ES2025.Collection` | 43 | 43 |
| ES2024 baseline, exact optional properties off | 1 | 1 |
| `ES2025.Collection` added, exact optional properties off | 0 | 0 |
| Strict app settings with `skipLibCheck: true` | 0 | 0 |

Of the 44, 43 were TS2320 conflicts in Mantine props and one was a missing `ReadonlySetLike`. With `skipLibCheck` on, both compilers still rejected a bad Mantine prop, a bad route parameter, a bad mutation payload, and an explicit `undefined` in a patch.

Add a second CI pass: `tsc -p tsconfig.json --skipLibCheck false --exactOptionalPropertyTypes false --lib ES2024,ES2025.Collection,DOM,DOM.Iterable`. [skipLibCheck](https://www.typescriptlang.org/tsconfig/skipLibCheck.html)

| Check | Observed result in the Windows fixture |
| --- | --- |
| `tsc -p tsconfig.json`, `tsc -p tsconfig.worker.json` | Passed. Planted type errors in a prop, a route parameter, a mutation payload and a Worker title each failed. |
| `vite build` and headless Edge | Typed-link navigation, edit and save worked. The JS entry was 570.57 kB minified (176.60 kB gzip). |
| `biome ci --error-on-warnings` and Lefthook commits | Clean sources passed. Unformatted code and an explicit `any` were blocked. A clean staged file committed despite an unstaged bad edit. |

**Biome.** One `biome.json` with formatting, import organization, `vcs.enabled`, `vcs.clientKind: "git"`, `vcs.useIgnoreFile` and `linter.rules.preset: "recommended"`. Explicit `any`, `debugger`, unused imports and variables, and non-null assertions are errors. Scope with `files.includes`. [Biome configuration](https://biomejs.dev/reference/configuration/)

**Lefthook.** Commit `lefthook.yml` and run `lefthook install`. The pre-commit job:

1. Reads staged paths with `git diff --cached --name-only -z --diff-filter=ACMR`.
2. Exports the index with `git checkout-index --all --prefix=<tmp>/`.
3. Runs `biome check --error-on-warnings` inside the snapshot.
4. Removes the snapshot.

Test Biome's `--staged` flag against the same cases before switching to it. [Lefthook](https://github.com/evilmartians/lefthook) · [Biome CLI](https://biomejs.dev/reference/cli/)

| Script | Contract |
| --- | --- |
| `check` / `fix` | `biome check --error-on-warnings`; `fix` adds `--write`. |
| `typecheck` / `build` | Both type checks, the asset build and the Worker bundle. |
| `ci.yml` | Lockfile install, `biome ci --error-on-warnings`, type checks, the Python suite and build. No secrets. Set `permissions: contents: read`. Pin actions to commit SHAs or use a workflow lockfile. |

### Storage and credential boundaries

| Records | Invariant |
| --- | --- |
| Control: users, sessions, keys, runner repositories | The Google subject identifies a user, who maps to one workspace database. Session, bot-key and job-key hashes are indexed. The runner repository and encrypted dispatch token are stored per user. |
| Workspace: settings and discovered options | Settings are versioned and validated against the shared schema. Discovered options record when and by which run they were found. |
| Workspace: Google connection | Encrypted refresh token, scopes and connection generation. Disconnecting blocks late writes and broker tokens. |
| Workspace: tasks and history | Source facts and personal overrides are separate, with a revision. An edit commits together with its history. `T-001` IDs keep their sequence. |
| Workspace: sources, cursors, batches | Keyed by provider account and upstream ID. Extraction is deduplicated by inputs and versions. |
| Workspace: runs and usage | At most one active run. Each run records its trigger, state, claim generation, lease, GitHub run ID, debug flag and per-source outcomes. Usage is keyed by model and quota window. |

### Shared actions and observable results

| Operation | Inputs and result |
| --- | --- |
| Read brief / search / detail | Owner-scoped tasks with ID, revision, title, deadline, plan, status, reason, evidence and freshness. Another user's task looks the same as a missing one. |
| Add task | Title and optional date or notes. Returns the task and its revision. An operation ID makes retries idempotent. |
| Edit / complete / drop / reopen | Task ID and expected revision. Omitted fields are kept; null clears. A stale revision returns 409 with the latest values. |
| Request refresh / get run | Returns a run ID at once (HTTP 202); repeat requests return the same ID. Status shows queued, dispatched, running, per-source progress, final state, and runner problems such as "reconnect" or "sync". |
| Read / update settings | Website only. Validates against the schema. Returns the saved version. Applies from the next run. |
| Manage connections or keys | Signed-in settings only. Secrets are revealed once. A revoked bearer key or job key gets 401. |

**Worked edit example.**

1. Alice's task has revision 4 and a Thursday deadline.
2. The browser plans it for Friday and receives revision 5.
3. A refresh moves the deadline to Monday. Both clients show Monday due and Friday planned, still at revision 5.
4. A bot completion sent with revision 4 gets a conflict. After rereading, it completes the task.
5. Replaying the old event keeps the task completed. A genuinely new review request may resurface it once; a title change cannot.

[structured.py](../core/structured.py) reopens a user-closed task whenever `closed_token` differs from `modified_token`. For GitHub, that token hashes the whole PR payload except `updated_at`. Narrow this rule.

**Renewed reviews.** Compare the user's `review_requested` timeline event (`id`, `created_at`, `requested_reviewer`) with the closure time, and deduplicate per PR. If the evidence is ambiguous, keep the task closed. [Timeline events](https://docs.github.com/en/rest/issues/timeline)

### Run lifecycle and recovery

A run moves from queued to dispatched, running, and a terminal state. Claims are atomic, and leases are renewed during long steps. Every batch commit, cursor advance and finish checks the claim generation and the Google connection generation in the same transaction. A job with an expired claim cannot overwrite newer work. If GitHub cancels a job, the lease expires and the next dispatch resumes from the last checkpoint. The [CLI](../app.py) and [Drive reader](../connectors/drive.py) print titles and errors today. Route hosted output through the quiet-mode allowlist unless debug is on.

### Repeatable acceptance cases

| Case | Pass condition |
| --- | --- |
| Two users both see issue ABC-1 | Data and runs stay isolated across browser and MCP. A job opens only its own database. |
| Cross-user secrets | One user's database token fails on another's database. A job key gets only its own user's Google token. |
| Settings parity | Settings imported from the owner's `config.yaml` build an identical `config`. An invalid value is rejected on the website and again by the job. |
| Thursday deadline and Friday plan | The worked example holds on both clients, and a replay creates no duplicate. |
| Personal schedule and reviews | A task planned for today enters Today at local midnight. A future plan doesn't hide an earlier deadline. Renaming a PR keeps a closed review closed. |
| Disconnect race | Disconnect Google mid-fetch. The broker refuses tokens, and late commits change nothing. |
| Outdated fork | A fork behind the required version marks the run "Update your fork" and writes nothing else. |
| Dispatch failure | An expired dispatch token leaves the run queued, and "Reconnect your runner repository" is shown. |
| Quiet and debug logs | Sentinel fixtures produce quiet logs with none of the sentinels, including on crashes. A debug run prints them and is marked debug. The next run is quiet again. |
| Manual run from GitHub | Running `refresh.yml` from GitHub with no run ID creates and claims one run for that repository's user. |
| One source fails | Jira fails while Gmail updates. Jira keeps its tasks and checkpoint. A retry, then a replay with zero changes. |
| Two triggers and a crash | Cron and manual requests at once produce one run. Kill the job after one batch; the next dispatch resumes it. |
| Missing or exhausted Gemini key | Structured sources and manual edits work, and AI items stay pending. Each pending item is processed once after the fix. |
| Prompt injection | A message instructing the model produces schema-valid output and no side effects. |
| Key rotation and sign-out | Old bot keys and job keys fail on their next request. Others keep working. Logout revokes one session. |
| Migration and unattended refresh | A double import is idempotent. A laptop-off daily run succeeds. Restoring one user's database leaves the others untouched. |

### What still needs real-world confirmation

- The dispatch-to-start delay and the minutes per run.
- The Turso engine and Python driver compatibility.
- Wildcard support in `run_worker_first`.
- The Dot client's credential flow.
- Whether the owner's Workspace admin accepts the web OAuth client.
- Whether the client organization approves or blocks fine-grained GitHub tokens.
- For someone else's fork: whether they must enable workflows by hand. GitHub documents only that scheduled workflows are off by default in forks. A manual enable is acceptable.

## Build log, 9 December 2026

**Deployed.** Worker `work-briefing` at https://work-briefing.ahsan-khan.workers.dev with a 15-minute Cron Trigger. Turso group `briefing` in `aws-ap-south-1` holds `wb-control` and one `wb-u-<id>` database per user. The project repository `ehsan18t/work-briefing` is public, runs `refresh.yml`, and is the owner's runner repository.

**Verified live.**

| Check | Result |
| --- | --- |
| Tenancy spike | A database-scoped token got HTTP 401 on the other database; the group token opened both; a guarded batch rolled back. |
| `run_worker_first` wildcards | `/api/*`, `/auth/*`, `/mcp` reach the Worker; `/tasks` gets the SPA fallback. |
| Owner import | 2,978 raw items, 41 transcripts, 19 tasks, 24 patch-log rows, as counted in the review. A second import wrote nothing. |
| Website API, 26 cases | CSRF header required; idempotent add; stale revision returns 409 with the latest values; a second user gets 404 for the owner's task and has an independent `T-001`; MCP initialize, tools, edits and conflicts; the old bot key fails after rotation; the broker refuses a bad job key; invalid and stale settings are rejected. |
| Ranking parity | 170 Python fixtures ranked identically by the Worker (`npm test`). |
| Python suite | 144 original tests plus 23 hosted-job tests pass. |
| First hosted refresh | Dispatched from the website; a repeat request returned the same run. The job claimed it 23 seconds after dispatch. GitHub, Jira and AI extraction succeeded; Google sources showed "needs connection". It worked through the imported backlog in 24 AI chunks, saving after each, and wrote 2,823 rows in 24 minutes. Open tasks grew from 17 to 68 while the website stayed usable. |
| Public log | Only `[job]` lines. 27 private names, domains and task titles searched: no hits. |
| Web app | Sign-in page, Today, quick add, plan for today (moves into Top three with its reason), task drawer with history, Settings tabs, checked in the in-app browser against `wrangler dev`. |

**Departures from the plan, and why.**

- **The job runs the engine on a local copy.** `jobs/snapshot.py` copies the engine tables from Turso into SQLite, runs the unchanged engine, then writes back only changed rows. A column the website changed during the run keeps the website's value (three-way merge per column), a task ID the website took is renumbered, and ID counters only move forward. Every write is guarded by the run's claim generation and the Google connection generation. This keeps all 144 engine tests valid and needs no Python database driver: `jobs/hrana.py` speaks Turso's HTTP protocol with the standard library. Write-backs happen after sync, transcripts, each AI chunk and review, so an interrupted run resumes from the last checkpoint.
- **Workspace databases are created by the Worker** on first sign-in, with the Turso platform token, for emails in the `ALLOWED_EMAILS` secret. The owner was provisioned by `python -m jobs.admin provision`, keyed by the work email in `config.yaml`. The database token is minted on **Reveal**.
- **Secret names.** GitHub reserves the `GITHUB_` prefix, so the data token is `BRIEFING_GITHUB_TOKEN`, passed to the job as `GITHUB_TOKEN`.
- **Backstop schedule.** `refresh.yml` runs every six hours but only claims a run the website queued and could not dispatch. It never starts a new one, so it spends no Gemini quota.
- **Owner's dispatch token.** For now the owner's runner uses the owner's `gh` login token (classic, `repo` and `workflow`), as the owner approved. Replace it with a fine-grained token: Settings → Connections → Runner repository.

**Added after the first build.**

- **Pre-fill (backfill).** `collector.initial_backfill_days` (default 30, up to 90, 0 = off) makes a user's first refresh read that far back, as `app.py backfill` does locally. **Backfill now** on the website, `backfill_days` on the bot's `request_refresh`, and the workflow's `backfill_days` input do the same on demand. The run records the days it used.
- **Info category.** A fifth chat role, `info`, and a fyi note type, `info` (IDs `I-001`): knowledge to keep up with, such as status updates, advisories, policies and release notes, that may need action later but is never a task unless someone names the user. Security advisories about tools the user's projects use become info notes instead of being ignored. Info notes stay on the Today page until dismissed; announcements and learning notes show for `ranking.fyi_days`. Notes can be dismissed on the website or with the bot's `dismiss_note`.
- **Job version 2.** Migration `0003_backfill.sql` raises `min_job_version` to 2, because older jobs reject the new settings. Forks see "Update your fork" until they sync.

**Needs the owner.**

1. Sign in with the work Google account (the account in `config.yaml`), then **Settings → Connections → Connect Google**. This is also the first check of the web client's publishing status and the Workspace admin's acceptance. Signing in with another allowlisted account creates a separate, empty user.
2. Replace the dispatch token with a fine-grained one.
3. Optional: the backup bundle in `backups/` still holds the pre-rewrite history.

## Production, later

Out of scope for the proof of concept. Opening the product to the public changes:

- **Collector compute.** Move off GitHub Actions to infrastructure whose terms allow running a service. Verified candidates on 9 December 2026: Google Cloud Run Jobs, Cloudflare Workflows on Workers Paid ($5/month minimum), or a dedicated server.
- **Google verification.** Restricted scopes need verification and a security assessment, renewed at least every 12 months. Unverified apps are capped at 100 new users. [Restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) · [Unverified apps](https://support.google.com/cloud/answer/7454865)
- **GitHub App instead of pasted tokens.** GitHub recommends an App to act "on behalf of a user or in an organization". New Apps support only expiring tokens from 5 January 2027. [When to build a GitHub App](https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/deciding-when-to-build-a-github-app)
- **Atlassian 3LO instead of API tokens.** Atlassian says "Apps that collect API tokens ... don't comply". [Atlassian 3LO](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/)
- **Paid Gemini only.** Required by the Gemini terms and the Workspace data policy. Only paid services may be offered to users in the EEA, Switzerland or the UK.
- **Self-service sign-up.** Create workspace databases and scoped tokens through Turso's Platform API, on paid tiers.

**Search (later addition).** Migration 0005 adds `task_search`, an FTS5 trigram index over title, project, notes and source key, with insert, update and delete triggers on `tasks`. Verified on Turso (SQLite 3.47): trigram with `remove_diacritics`, external content, triggers and bm25. The snapshot skips triggers, and `min_job_version` is 4. `GET /api/tasks` and the bot's `search_tasks` take `since`, `until`, `limit` and `cursor`. Measured locally on 20,000 tasks: about 3 ms of Worker CPU per search.
