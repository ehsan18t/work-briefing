# Runner setup

Your refreshes run on GitHub Actions in your **runner repository**: the project repository itself for its owner, or your own fork for anyone else. The website starts a run the moment you press **Refresh now**. Each run reads only your data, with secrets only you can see.

**Before you start:** sign in on the website with Google, review **Settings**, and connect Google under **Settings → Connections**.

## 1. Choose the runner repository

- **The owner** uses the project repository.
- **Everyone else** forks it with their own GitHub account. A public fork is free to run, and its logs are public too. The job prints only run IDs, stages, counts and error categories unless you ask for debug logs.
- In the fork's **Actions** tab, enable workflows if GitHub shows them as disabled. The project repository cannot do this for you.

## 2. Add the Actions secrets

In the runner repository, open **Settings → Secrets and variables → Actions → New repository secret**.

| Secret | Value | Where it comes from |
| --- | --- | --- |
| `BRIEFING_API_URL` | The website address | Shown on **Settings → Connections** |
| `BRIEFING_JOB_KEY` | Your job key | **Settings → Connections → Create**. Shown once; rotating it stops the old one. |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Your workspace database and a token for it alone | **Settings → Connections → Reveal**. The token opens only your database. |
| `GEMINI_API_KEY` | Your Gemini key | [AI Studio](https://aistudio.google.com/apikey). Without it, sources still sync and AI work waits. |
| `BRIEFING_GITHUB_TOKEN` | Optional: a token that can read your work repositories | See below. GitHub reserves secret names starting with `GITHUB_`. |
| `JIRA_API_TOKEN` | Optional: your Atlassian API token | [Atlassian API tokens](https://id.atlassian.com/manage-profile/security/api-tokens) |

**With Jira, also add a secret** `JIRA_SITE`: your Jira address, such as `https://your-site.atlassian.net`. The job sends your Jira token only to this site, even if the website's Jira setting names another one. Make it a secret, not a variable: GitHub prints variables in the public log, and the address can name your employer or client.

**The database token expires after 90 days.** The website warns two weeks before. Create a new one under Settings → Connections and replace `TURSO_AUTH_TOKEN`. **Revoke all** stops every earlier token at once, including one you think has leaked; refreshes fail until you update the secret.

**The GitHub data token.** Prefer a fine-grained token whose resource owner is the organization that owns the repositories, with only those repositories selected and read-only Metadata, Pull requests and Issues. The organization may need to approve it. Fine-grained tokens cannot read CI status, so it shows as unknown. A classic token with only the `repo` scope also works and can read CI status, but it can write to every repository you can reach.

## 3. Connect the repository to the website

Create a **fine-grained personal access token**:

- Resource owner: your own account
- Repository access: **only** the runner repository
- Permissions: **Actions: Read and write** (Metadata read-only is added automatically)
- An expiry date

On **Settings → Connections → Runner repository**, enter `owner/repo` and the token, then **Connect**. The website checks that it can read the repository's `refresh.yml` and stores the token encrypted.

## 4. Run it

Press **Refresh now** on the Today page. The status shows *Waiting for GitHub*, then *Running*, then *Finished* with a link to the log.

- **Every morning**, the website starts a refresh after your morning hour (Settings → Profile).
- **From GitHub**, Actions → refresh → Run workflow also works. Leave the run ID empty.
- **The first refresh reads back** 30 days by default (Settings → Sources → First refresh; 0 turns it off). Later refreshes read only what is new.
- **To read back again**, use Settings → Connections → **Backfill now** with a number of days (up to 90), or the `backfill_days` field in GitHub's Run workflow form. A large backfill can use up the day's model quota; the rest is processed by later refreshes.
- A scheduled backstop every six hours picks up a refresh the website queued but could not start. It never starts a new one.

## Debug logs

**Settings → Connections → Run once with debug logs** prints titles, provider errors and tracebacks for that one run. The log is public, so use a test account. GitHub's **Run workflow** form has the same `debug` switch. The next run is quiet again.

## When something goes wrong

| Website shows | Do this |
| --- | --- |
| Reconnect your runner repository | The dispatch token expired or lost access. Create a new one and connect again. |
| Update your fork | On GitHub, open your fork and press **Sync fork**, then refresh. |
| Google: Reconnect | **Settings → Connections → Reconnect Google**. |
| Jira: Blocked | The Jira site in Settings is not your `JIRA_SITE` variable. Fix whichever is wrong. |
| The job never claimed this run | Workflows may be disabled in the Actions tab, or `TURSO_AUTH_TOKEN` expired. |
| A different Google account | Connecting another account than before asks first. Switching reads the new account from scratch; items from the old one stay until you close them. |
| GitHub or Jira: Not configured | Add the secret above, and set the site or repositories in Settings. |
| AI extraction: Quota used | The rest waits for the next run, after the model's daily reset. |
| GitHub never started the job | Check the Actions tab: workflows may be disabled, or Actions may be off for the repository. |
