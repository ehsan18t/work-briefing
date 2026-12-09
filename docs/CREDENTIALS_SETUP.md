# Credentials for building and deploying the proof of concept

This is the one-time setup that lets Claude implement, deploy and test the [cloud plan](CLOUD_IMPLEMENTATION_PLAN.md). Put every value in `.env` in the project root. `.env` is ignored by git, and [`.env.example`](../.env.example) lists every name. **Do not paste values into a chat.** Claude reads them from `.env` and never prints them.

Steps were checked against each provider's documentation on 9 December 2026.

## Summary

| # | What | `.env` name(s) | Needed for | Time |
| --- | --- | --- | --- | --- |
| 1 | Cloudflare API token and account ID | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Deploying the Worker | 5 min |
| 2 | Turso organization slug and Platform API token | `TURSO_ORG`, `TURSO_API_TOKEN` | Creating databases and scoped tokens | 10–15 min (needs WSL) |
| 3 | GitHub CLI `workflow` scope | none (`gh` login) | Creating the repository, pushing workflows, setting Actions secrets | 2 min |
| 4 | Google Web OAuth client | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Website sign-in and Google data access | 10 min |
| 5 | Two answers (below) | none | Repository name and MCP client | 1 min |
| 6 | Already in `.env` | `GEMINI_API_KEY`, `GITHUB_TOKEN`, `JIRA_API_TOKEN` | The collector | done |
| 7 | Dispatch token (**later**) | `BRIEFING_DISPATCH_TOKEN` | Starting runs from the website | Claude will ask in phase 1 |

Claude generates the other secrets itself: the encryption key, job keys, bot keys, session secrets and per-database tokens.

## 1. Cloudflare

1. **API token.** Open [API Tokens](https://dash.cloudflare.com/profile/api-tokens) (My Profile → API Tokens) and select **Create token**. Choose the **Edit Cloudflare Workers** template, keep its defaults, and select **Create token**. Copy the token into `CLOUDFLARE_API_TOKEN`. Cloudflare shows it only once.
   - The template grants Workers scripts, routes, KV, R2 and tail access, plus account and user read. [Template reference](https://developers.cloudflare.com/fundamentals/api/reference/template/)
2. **Account ID.** Open **Workers & Pages** and copy **Account ID** from **Account Details** into `CLOUDFLARE_ACCOUNT_ID`. You can also press Ctrl+K and search "Copy account ID". [Find account ID](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/)
3. **workers.dev subdomain.** On **Workers & Pages**, check that **Your subdomain** is set; if not, select **Change** and choose one. The site will live at `https://work-briefing.ahsan-khan.workers.dev` (deployed 9 December 2026). Tell Claude the subdomain, or Claude reads it with the token. [workers.dev](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)

Wrangler reads `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` for non-interactive deploys. [Wrangler variables](https://developers.cloudflare.com/workers/wrangler/system-environment-variables/)

## 2. Turso

Turso documents creating the first Platform API token **only through its CLI**. On Windows the CLI needs WSL ("Installing the Turso CLI on Windows requires that you have WSL installed"). This machine's only WSL distribution is Docker Desktop's internal one, so install Ubuntu first.

1. In PowerShell, run `wsl --install -d Ubuntu`, then open **Ubuntu** from the Start menu and create a Linux user.
2. Inside Ubuntu, install the Turso CLI with the command on [Turso CLI installation](https://docs.turso.tech/cli/installation).
3. Run `turso auth login` and sign in (or sign up) in the browser.
4. Run `turso org list` and copy your organization (or personal account) slug into `TURSO_ORG`.
5. Run `turso auth api-tokens mint work-briefing-dev --org <your-slug>` and copy the token into `TURSO_API_TOKEN`. Turso shows it only once. [Mint API tokens](https://docs.turso.tech/cli/auth/api-tokens/mint)

With this token, Claude uses Turso's Platform API to do the rest:

- create the group in the location closest to you;
- create the control and workspace databases;
- mint per-database tokens: [create database token](https://docs.turso.tech/api-reference/databases/create-token), [create group](https://docs.turso.tech/api-reference/groups/create).

You can revoke the API token in Turso after the demo.

## 3. GitHub CLI

`gh` is already logged in on this machine as your personal account (`ehsan18t`), with the `repo` scope. Pushing workflow files needs one more scope: GitHub's `workflow` scope "grants the ability to add and update GitHub Actions workflow files". [OAuth scopes](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)

1. Make sure the personal account is active by running `gh auth switch --user ehsan18t`.
2. Run `gh auth refresh --hostname github.com --scopes workflow` and approve it in the browser. [gh auth refresh](https://cli.github.com/manual/gh_auth_refresh)

Claude then creates the public repository, pushes the (already cleaned) history, and sets the Actions secrets with `gh secret set`. A second, work GitHub account is also logged in on this machine; it isn't used for this.

## 4. Google Web OAuth client

Use the **same Google Cloud project** as your existing `credentials.json`, because its APIs are already enabled. That file is a desktop client; the website needs a separate **Web application** client.

1. Open [Google Auth Platform → Clients](https://console.developers.google.com/auth/clients), select **Create client**, and choose **Web application**. Name it "work-briefing web".
2. Under **Authorized redirect URIs**, add both:
   - `https://work-briefing.ahsan-khan.workers.dev/auth/google/callback`
   - `http://localhost:8787/auth/google/callback` (local testing; Google allows plain HTTP only for localhost)
3. Select **Create**. Copy the client ID into `GOOGLE_CLIENT_ID` and the secret into `GOOGLE_CLIENT_SECRET`. Google shows the secret only once. Changes can take from 5 minutes to a few hours to apply. [Manage OAuth clients](https://support.google.com/cloud/answer/15549257)
4. Open [Audience](https://console.developers.google.com/auth/audience) and select **Publish app**. Otherwise test-user grants "expire seven days from the time of consent". You'll see Google's "unverified app" screen when signing in. That is expected for this personal demo. [Publishing status](https://support.google.com/cloud/answer/15549945)

Claude can't sign in with your Google account. You click through the consent screen once on the deployed site.

## 5. Two answers

1. **Repository name.** Claude will use `ehsan18t/work-briefing` (public) unless you say otherwise.
2. **The bot ("Dot").** Which MCP client is it, and where does it run? Claude needs to know whether it accepts a custom `Authorization: Bearer` header, or only MCP OAuth.

## 6. Already in `.env`

`GEMINI_API_KEY`, `GITHUB_TOKEN` and `JIRA_API_TOKEN` already exist and are reused. Optional but recommended: replace `GITHUB_TOKEN` with a fine-grained, read-only token, because the current one has admin and delete permissions. See [GitHub data token](CLOUD_IMPLEMENTATION_PLAN.md#github-data-token).

## 7. Later: dispatch token

After the repository exists, Claude will ask for a fine-grained token so the website can start runs. Set it up as follows:

- **Resource owner:** your personal account.
- **Repository access:** only `work-briefing`.
- **Permissions:** Actions, Read and write.
- **Expiry:** set one.

It goes in `BRIEFING_DISPATCH_TOKEN`.

## When you're done

Start a new session and say: "Credentials are in `.env`. Follow `docs/CLOUD_IMPLEMENTATION_PLAN.md` and `docs/CREDENTIALS_SETUP.md`." Claude first checks each credential with a read-only call: Cloudflare's token-verify endpoint, Turso's token list, `gh auth status`, and Google's client configuration. It reports anything missing before building.
