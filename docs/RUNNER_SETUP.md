# User & GitHub Actions Runner Setup

This guide walks a signed-in user through connecting their Google Workspace account, configuring projects and sources, setting up their **runner repository** on GitHub Actions, and running their first refresh.

Your refreshes run inside your own GitHub Actions runner repository (the main repository if you are the instance owner, or your own public fork if you are another user). Each run reads only your own data using secrets that only you control.

---

## Step 1: Sign In and Connect Google

1. Open your Work Briefing website URL and click **Sign in with Google**.
2. Open **Settings -> Profile**:
   * Enter your **Name**, **Other names people use for you** (nicknames or first name colleagues use in chat/meetings), **Work email**, **Timezone** (for example, `Asia/Dhaka` or `America/New_York`), and **Morning refresh hour** (the local hour when your daily automatic refresh triggers).
   * Click **Save settings**.
3. Open **Settings -> Sources** and turn on the Google sources you want (**Gmail**, **Calendar**, **Chat**, **Meeting notes**), then click **Save settings**.
4. Open **Settings -> Connections -> Google** and click **Connect Google**.
   * Approve the read-only permissions for the sources you enabled.
   * *(If the app is an External unverified app, click **Advanced -> Go to Work Briefing (unsafe)** to complete consent.)*

---

## Step 2: Choose Your Runner Repository

* **If you are the instance owner:** Use your main `work-briefing` repository.
* **If you are another invited user:**
  1. Open the upstream repository on GitHub and click **Fork** (under your **personal** GitHub account, not a work account). Keep it **Public** so GitHub Actions standard runners are free.
  2. In your fork, open the **Actions** tab. If GitHub shows a banner saying workflows are disabled on forks, click **I understand my workflows, go ahead and enable them**.

> Note on privacy: Actions logs on a public repository are public. By default, Work Briefing runs in **quiet mode**, printing only run IDs, stage names, item counts, and error categories (never email bodies, chat text, or task titles).

---

## Step 3: Add Repository Secrets in GitHub

In your runner repository on GitHub, open **Settings -> Secrets and variables -> Actions**, click the **Secrets** tab, and click **New repository secret** for each secret below.

### Required Secrets (Core Sync)

| Secret Name | Value | Where to Get It |
| :--- | :--- | :--- |
| `BRIEFING_API_URL` | Your Work Briefing site URL | Shown in **Settings -> Connections -> Runner secrets** |
| `BRIEFING_JOB_KEY` | Your per-user job key | **Settings -> Connections -> Runner secrets -> Create** (shown once; rotating invalidates the old key) |
| `TURSO_DATABASE_URL` | Your personal workspace DB URL | **Settings -> Connections -> Runner secrets -> New token** |
| `TURSO_AUTH_TOKEN` | Your 90-day workspace DB token | Shown alongside `TURSO_DATABASE_URL` above (scoped strictly to your database alone) |
| `GEMINI_API_KEY` | Your Gemini API key | Create one in [Google AI Studio](https://aistudio.google.com/apikey). Without it, sources still sync and AI extraction stays pending. |

> **Database token rotation:** `TURSO_AUTH_TOKEN` expires every **90 days**. Work Briefing warns you two weeks before expiry. Click **New token** in **Settings -> Connections -> Runner secrets** and update the GitHub secret. Click **Revoke all** if you ever suspect a leak.

### Optional Secrets (GitHub PRs & Jira Cloud)

| Secret Name | Value | Notes |
| :--- | :--- | :--- |
| `BRIEFING_GITHUB_TOKEN` | Personal access token to read your work PRs/repos | GitHub reserves names starting with `GITHUB_`, so this uses `BRIEFING_GITHUB_TOKEN`. See details below. |
| `JIRA_SITE` | Single Jira Cloud site URL, e.g. `https://your-site.atlassian.net` | **Must be a Secret, not a Variable** (Variables are printed in public Actions logs). The runner sends your Jira token only to pinned sites. |
| `JIRA_API_TOKEN` | Your Atlassian API token | Create one at [Atlassian Account -> Security -> API tokens](https://id.atlassian.com/manage-profile/security/api-tokens). |
| `JIRA_SITES_JSON` | JSON map for **multiple** Jira Cloud sites | Use this instead of (or alongside) `JIRA_SITE` + `JIRA_API_TOKEN` when different projects live on separate Jira Cloud sites. See format below. |

#### Choosing a GitHub Data Token (`BRIEFING_GITHUB_TOKEN`)
* **Recommended (Fine-grained personal access token):**
  1. On GitHub, click your avatar -> **Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens -> Generate new token**.
  2. Set **Resource owner** to the organization (or account) that owns your work repositories.
  3. Under **Repository access**, pick **Only select repositories** and choose only the repositories you work on.
  4. Under **Permissions -> Repository permissions**, grant **Read-only** access to **Metadata**, **Pull requests**, and **Issues**.
  5. *(Note: Fine-grained tokens cannot read the GitHub Checks API, so CI status appears as unknown. If you need live CI pass/fail status, a **Tokens (classic)** token with the `repo` scope can read it, though classic tokens have write access.)*

#### Multi-Site Jira Format (`JIRA_SITES_JSON`)
If your projects live on separate Jira Cloud sites, add one `JIRA_SITES_JSON` secret containing a JSON object mapping each site origin to its API token (or `{ "token", "email" }` if each site uses a different Atlassian email):

```json
{
  "https://project-a.atlassian.net": "ATATT3x...",
  "https://project-b.atlassian.net": {
    "token": "ATATT3y...",
    "email": "you@other-domain.com"
  }
}
```

---

## Step 4: Connect Your Runner Repository to Work Briefing

This lets the website trigger your GitHub Actions workflow whenever you click **Refresh** or when your morning schedule fires.

1. On GitHub, open **Settings -> Developer settings -> Personal access tokens -> Fine-grained tokens -> Generate new token**.
2. Configure the token:
   * **Token name:** `work-briefing-dispatch`
   * **Resource owner:** Your personal GitHub account (the owner of your runner repo)
   * **Expiration:** Choose an expiry date (for example, 90 days)
   * **Repository access:** **Only select repositories** -> select your runner repository (`work-briefing`)
   * **Permissions -> Repository permissions:** Set **Actions** to **Read and write** (*Metadata: Read-only* is selected automatically)
3. Click **Generate token** and copy it.
4. In Work Briefing, open **Settings -> Connections -> Runner repository**.
5. Enter `your-github-username/work-briefing` and paste the dispatch token, then click **Connect**.
   * The website verifies it can read `.github/workflows/refresh.yml` and stores the token encrypted.

---

## Step 5: Run Your First Refresh and Configure Projects

1. Go to **Today** and click **Refresh**.
   * The status pill progresses through **Waiting for GitHub**, **Running**, and **Finished**, with a link to run details and logs.
   * Your first refresh reads back **30 days** by default (configurable in **Settings -> Sources -> First refresh**; set to `0` to skip backfill).
   * During this first run, the runner discovers your available **Google Chat spaces**, **GitHub repositories**, and **Jira projects/statuses** so you can select them from dropdowns instead of typing them by hand.
2. Once the first run finishes, open **Settings -> Projects** to set up your projects:
   * Add a project card for each project you work on.
   * Pick its **Google Chat spaces / group chats**, **GitHub repositories**, and **Jira Cloud site & project keys** directly from the discovered lists.
   * Click **Save settings**.
3. *(Optional)* To pull historical messages for newly selected Chat spaces or repos, open **Settings -> Connections -> Runs**, enter the number of days under **Backfill** (up to 90), and click **Backfill now**.

---

## How Ongoing Refreshes Work

* **Automatic daily refresh:** Every 15 minutes the Cloudflare Worker checks if your configured **Morning refresh hour** (**Settings -> Profile**) has passed for today and dispatches one automatic refresh per day.
* **Manual refresh:** Click **Refresh** on **Today**, run the `request_refresh` MCP tool, or trigger **Actions -> refresh -> Run workflow** directly on GitHub (leaving `run_id` blank).
* **Skip AI option:** In GitHub's **Run workflow** form, turning on `skip_briefing` syncs all sources and extracts transcripts while leaving briefing chunks pending (useful if you want to process a large backlog manually with [docs/MANUAL_AI.md](MANUAL_AI.md)).
* **6-hour backstop schedule:** The workflow's `cron: "23 */6 * * *"` only picks up runs that the website queued but failed to dispatch. It never starts duplicate runs on its own.
* **Live Calendar sync (no runner needed):** Independently of GitHub Actions, the Cloudflare Worker syncs your Google Calendar live every 5 minutes and re-verifies each meeting right before Telegram alerts fire.

---

## Debug Logs

If a run fails and quiet logs do not show enough detail, open **Settings -> Connections -> Runs** and use **Run once with debug logs** (or set `debug: true` in GitHub's **Run workflow** form).
* Applies to that single run only; the next run returns to quiet mode.
* **Warning:** Because public Actions logs are visible to anyone, only use debug mode with a test account or when you are comfortable with titles and provider errors appearing in the run log.

---

## Next Steps

* Connect the **Telegram bot** (for 10m/1m meeting alerts, live reschedule notifications, daily digests, and voice/text capture) and your **MCP AI assistant** using **[Telegram Bot & MCP Setup](TELEGRAM_AND_MCP.md)**.

---

## Troubleshooting

| Website Message | Cause and Fix |
| :--- | :--- |
| **Reconnect your runner repository** | Your GitHub dispatch token expired or lost access. Generate a new fine-grained token (Step 4) and click **Replace** under **Settings -> Connections -> Runner repository**. |
| **Update your fork** | Your fork is behind the upstream code version required by the database. On GitHub, open your fork, click **Sync fork -> Update branch**, and refresh again. |
| **Google: Reconnect** | Your Google refresh token was revoked or expired. Open **Settings -> Connections -> Google** and click **Reconnect Google**. (If this happens every 7 days, publish the Google OAuth app as described in [docs/GOOGLE_SETUP.md](GOOGLE_SETUP.md).) |
| **Jira: Blocked** | The Jira site URL configured in **Settings -> Projects** (or **Settings -> Sources -> Jira**) is not pinned in your runner repository's `JIRA_SITE` or `JIRA_SITES_JSON` **secret**. Update whichever side does not match. |
| **GitHub or Jira: Not configured** | Add `BRIEFING_GITHUB_TOKEN` or `JIRA_API_TOKEN` + `JIRA_SITE` (or `JIRA_SITES_JSON`) to your runner repository's Actions secrets, and enable the source in **Settings -> Sources** or **Settings -> Projects**. |
| **The job never claimed this run** | Check your fork's **Actions** tab to confirm workflows are enabled, and verify `TURSO_AUTH_TOKEN` has not expired. |
| **AI extraction: Quota used / Partial** | Your daily Gemini API quota was reached. All synced data is saved; remaining chunks will finish on the next run after midnight Pacific (or process them immediately with [docs/MANUAL_AI.md](MANUAL_AI.md)). |
| **Switching Google accounts** | Connecting a different Google account prompts for confirmation. Read cursors reset for the new account while existing tasks remain until you close them. |

### Isolated hosted-AI release (separate from legacy refresh)

Do not put provider keys, Turso credentials, the legacy job key, or a personal
access token in the hosted-AI job. Do not point an AI grant at `refresh.yml`.
Normal manual, scheduled and Sync only refreshes keep their existing workflow.
The hosted workflow is dispatch-only, has no matrix, uploads no artifacts and
prints only a terminal category. Direct launches are **not** grants.

* `.github/workflows/hosted-ai.yml` checks out the exact event commit. Its
  Ubuntu-hosted job verifies `release/hosted-ai.sha256` before starting the
  single Python collector in a read-only, unprivileged container. The digest
  pins the [official Python Linux/amd64 image](https://github.com/docker-library/repo-info/blob/master/repos/python/remote/3.13-slim-bookworm.md);
  Python runs in isolated no-site mode, with a reviewed standard-library-only
  import closure. No package installation, cache restore, dependencies from
  `requirements.txt`, mutable image tag, repository token or workspace mount.
  If code, image or workflow changes, refresh the lock from the exact release
  files, review the full diff, and approve a **new immutable release**. Do not
  silently replace an old approval or disable verification to adopt a fork.
* The reviewed launcher pins the Work Briefing installation origin. For a
  different installation, change it in the collector, review and register a
  different immutable release. Never put a destination in workflow inputs.
  Only the app run UUID and protocol marker cross the dispatch boundary.
  The collector requests a fresh [GitHub job identity token](https://docs.github.com/en/actions/reference/security/oidc)
  for the installation's `/ai/runner` audience on each RPC. It never receives a
  database credential or fetches the source text; the authenticated prepare
  RPC supplies only the committed references and expected render identity.
  A denied/missing prepare, expired claim, ambiguous execution or unverified
  receipt stops the job. The Worker owns checkpoint apply and authoritative
  reconciliation. The job can reconcile an Accepted reply once using its bound
  attempt, never upload the reply or checkpoint. An Accepted-only response
  remains held unless the Worker independently proves that the exact signed
  checkpoint was committed.
* The independently operator-approved Worker control record must bind the
  reviewed numeric GitHub owner and repository IDs, exact OIDC subject,
  immutable published release ID and exact fully qualified lightweight tag, checkout SHA,
  and `sha256:` plus the SHA-256 of the **raw lock file bytes** (not of a JSON
  wrapper or a runner-supplied string). The server independently checks the
  confirmed workflow run, attempt, exact commit, repo identity, step status,
  GitHub Actions check run/suite and release files against that record. The
  exact registered subject can use GitHub's
  [immutable ID-qualified subject format](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims)
  or the legacy name-only format, but the token never chooses the format and
  both require matching owner/repo IDs from GitHub's live REST evidence. The
  verifier bypasses cache for those reads and rejects aged responses. It
  rechecks that the approval did not change while fetching the proof.
  The Worker-side GitHub credential needs Contents read and Actions read/write
  for narrowly scoped dispatch and verification, and Checks read to verify the
  running check. It does not enter the job. No matching proof means no AI.
  Keep activation disabled until the durable Control admission exists:
  rotation/revocation of the subject, owner or release must invalidate old
  grants in the final reservations transaction, not just on the next attestation.
* Before enabling this path, check qualifying GitHub API/tag and runtime
  behavior in a separately approved **secret-free** installation with a dummy
  Worker and zero provider credentials/data. Check real host/token URL shape,
  job labels, job-step/check status and readiness lag, image startup, and the
  REST head branch and dispatch receipt for the exact fully qualified immutable
  tag. This repository's synthetic tests do not establish
  live compatibility. Never retry a failed tag spelling on a branch, infer an
  absent check run, dispatch automatically after ambiguous delivery, or use
  legacy refresh to recover. Account/data/billing approvals, trusted receipts
  and deployment are separate.
