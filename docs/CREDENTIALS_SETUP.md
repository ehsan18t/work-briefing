# Self-Hosting & Deployment Setup

This guide explains how an **instance owner** deploys their own hosted copy of Work Briefing on free tiers:

* **Cloudflare Workers** hosts the web app, REST API, MCP endpoint, Telegram webhook, and 1-minute Cron Trigger.
* **Turso** hosts the control database (`wb-control`) and one isolated SQLite workspace database per user (`wb-u-xxxxxxxx`).
* **Google Cloud** provides Google Sign-In and read-only Workspace OAuth.
* **GitHub Actions** runs the Python collector and AI extraction job (configured afterward in [Runner Setup](RUNNER_SETUP.md)).

> If someone else already hosts Work Briefing for you and invited your email, skip this guide and go straight to **[User & GitHub Actions Runner Setup](RUNNER_SETUP.md)**.

---

## Prerequisites

* **Node.js 24+** (`node -v`) and `npm`
* **Python 3.13+** (`python --version`) with `pip install -r requirements.txt`
* A free **Cloudflare** account, **Turso** account, **Google Cloud** project, and **GitHub** account
* *(Optional, for Telegram bot and voice capture)* A Telegram account and a free **Google AI Studio** API key (`GEMINI_API_KEY`)

---

## Quick Checklist of Credentials

Copy `.env.example` to `.env` in the repository root. `.env` is ignored by git.

| Service | Values Needed | Where They Go |
| :--- | :--- | :--- |
| **Cloudflare** | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | Local `.env` (for `npm run deploy`) |
| **Turso** | `TURSO_ORG`, `TURSO_API_TOKEN`, group token | Local `.env` + Worker secrets (`TURSO_PLATFORM_TOKEN`, `TURSO_GROUP_TOKEN`) |
| **Google Cloud** | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Local `.env` + Worker secrets |
| **Worker App** | `APP_KEY` (32-byte random key), `ALLOWED_EMAILS` | Worker secrets (keep a backup of `APP_KEY` in `.env`!) |
| **Telegram + Gemini** *(optional)* | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `GEMINI_API_KEY` | Worker secrets (see [Telegram & MCP Setup](TELEGRAM_AND_MCP.md)) |

---

## Step 1: Clone the Repository and Install Dependencies

```bash
git clone https://github.com/<your-github-username>/work-briefing.git
cd work-briefing
npm install
pip install -r requirements.txt
cp .env.example .env
```

---

## Step 2: Set Up Cloudflare

### 2.1 Choose Your `workers.dev` Subdomain
1. Log in to the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. In the left sidebar, open **Compute (Workers) -> Workers & Pages** (or **Workers & Pages**).
3. On the right side under **Account Details**, check **Your subdomain**. If none is set, click **Change** and pick one.
   * Your hosted app URL will be `https://work-briefing.<your-subdomain>.workers.dev`.
4. From the same **Account Details** panel, copy your **Account ID** and put it in `.env` as `CLOUDFLARE_ACCOUNT_ID`.

### 2.2 Create a Cloudflare API Token
1. Click the profile icon at the top right -> **My Profile -> API Tokens** (or open [API Tokens](https://dash.cloudflare.com/profile/api-tokens)).
2. Click **Create Token**.
3. Find the **Edit Cloudflare Workers** template and click **Use template**.
4. Under **Account Resources**, select your account. Leave the default permissions as-is, click **Continue to summary**, then **Create Token**.
5. Copy the token into `.env` as `CLOUDFLARE_API_TOKEN` (Cloudflare shows it only once).

---

## Step 3: Set Up Turso (Databases & Tokens)

Turso stores `wb-control` (users, sessions, keys) and one workspace database per user inside a Turso group (for example, `briefing`).

### 3.1 Install the Turso CLI
* **macOS / Linux:** Follow [Turso CLI installation](https://docs.turso.tech/cli/installation).
* **Windows:** The Turso CLI runs inside WSL. Install Ubuntu if needed (`wsl --install -d Ubuntu`), open **Ubuntu**, and install the Turso CLI inside WSL.

### 3.2 Log In, Create a Group, and Mint Tokens
Run these commands in your terminal (or Ubuntu WSL on Windows):

```bash
# 1. Sign in to Turso in your browser
turso auth login

# 2. Check your organization/account slug
turso org list
```
Copy your slug into `.env` as `TURSO_ORG`.

```bash
# 3. Create a database group in the region closest to you (run `turso group locations` to list regions)
turso group create briefing --location aws-ap-south-1

# 4. Create the control database inside that group
turso db create wb-control --group briefing

# 5. Get the control database hostname
turso db show wb-control --url
```
The URL will look like `libsql://wb-control-<your-org>.<region>.turso.io`. Convert `libsql://` to `https://` for `CONTROL_DB_URL` in `wrangler.jsonc` (for example, `https://wb-control-<your-org>.aws-ap-south-1.turso.io`).

Now mint the two tokens needed by the admin script and Cloudflare Worker:

```bash
# 6. Platform API token (creates per-user workspace databases on sign-up and runs migrations)
turso auth api-tokens mint work-briefing-platform --org <your-org>

# 7. Group token (allows the Worker to read/write wb-control and every workspace DB in the group)
turso group tokens create briefing
```

Save:
* The Platform API token in `.env` as `TURSO_API_TOKEN` (you will also set it as Worker secret `TURSO_PLATFORM_TOKEN`).
* The Group token somewhere temporary until Step 6 (you will set it as Worker secret `TURSO_GROUP_TOKEN`).

---

## Step 4: Set Up Google Cloud Web OAuth

Follow **[Google Cloud & OAuth Setup](GOOGLE_SETUP.md)**:
1. Complete **Steps 1 to 3** (create project, enable all 5 APIs, save Google Chat API Configuration, configure Google Auth Platform Branding, Audience, and Data Access scopes).
2. Follow **Step 4A (Web Application Client)** using your exact Worker callback URL:
   `https://work-briefing.<your-subdomain>.workers.dev/auth/google/callback`
3. Put the resulting `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`.

---

## Step 5: Update `wrangler.jsonc`

Open [`wrangler.jsonc`](../wrangler.jsonc) and update the `"vars"` block with your own values:

```jsonc
"vars": {
  "APP_URL": "https://work-briefing.<your-subdomain>.workers.dev",
  "TURSO_ORG": "<your-turso-org-slug>",
  "TURSO_GROUP": "briefing",
  "CONTROL_DB_URL": "https://wb-control-<your-turso-org-slug>.<region>.turso.io",
  "UPSTREAM_REPO": "<your-github-username>/work-briefing"
}
```

Note that `wrangler.jsonc` already configures `"triggers": { "crons": ["* * * * *"] }` for 1-minute notifications, 5-minute live calendar sync, and 15-minute morning refresh checks.

---

## Step 6: Generate `APP_KEY` and Set Cloudflare Worker Secrets

`APP_KEY` is a 32-byte base64 key used to encrypt stored Google refresh tokens and GitHub runner dispatch tokens. **Back it up in `.env` as `WORKER_APP_KEY`** (if you lose it and change it later, users must reconnect Google and their runner repo).

Generate a key:
```bash
python -c "import secrets, base64; print(base64.b64encode(secrets.token_bytes(32)).decode())"
```

Load `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` into your shell environment, then set each required Worker secret using `wrangler secret put`:

```bash
# Required secrets
npx wrangler secret put TURSO_GROUP_TOKEN
npx wrangler secret put TURSO_PLATFORM_TOKEN
npx wrangler secret put APP_KEY
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put ALLOWED_EMAILS

# Optional secrets (required only for Telegram bot notifications and voice/text capture)
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put GEMINI_API_KEY
```

Notes on specific secrets:
* **`ALLOWED_EMAILS`:** Comma-separated list of Google email addresses allowed to sign in (for example, `you@company.com,other@company.com`). Anyone else is rejected at login.
* **`TURSO_PLATFORM_TOKEN`:** Use the same value as `TURSO_API_TOKEN` from Step 3.
* **Telegram & Gemini secrets:** See **[Telegram Bot & MCP Setup](TELEGRAM_AND_MCP.md)** for creating the bot with `@BotFather`, generating `TELEGRAM_WEBHOOK_SECRET`, getting `GEMINI_API_KEY` from [Google AI Studio](https://aistudio.google.com/apikey), and registering the webhook.

---

## Step 7: Run Database Migrations and Deploy

1. Apply database migrations to `wb-control` (and any existing workspace databases):
   ```bash
   python -m jobs.admin migrate
   ```
2. Run verification checks before deploying:
   ```bash
   npm run check && npm run typecheck && npm test && npm run build
   python -m unittest discover -s tests
   ```
3. Deploy the frontend assets and Cloudflare Worker:
   ```bash
   npm run deploy
   ```
   *(Make sure `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are exported in your terminal environment.)*

4. Open `https://work-briefing.<your-subdomain>.workers.dev` and click **Sign in with Google**.
   * On first sign-in, the Worker automatically provisions your personal Turso workspace database (`wb-u-xxxxxxxx`) and applies all workspace migrations.

---

## Step 8: Complete User Setup

Once signed in to your deployed site:
1. Follow **[User & GitHub Actions Runner Setup](RUNNER_SETUP.md)** to connect Google sources, configure Projects, set up your GitHub Actions secrets, and run your first backfill.
2. Follow **[Telegram Bot & MCP Setup](TELEGRAM_AND_MCP.md)** to register your Telegram webhook, link your chat ID, and connect AI assistants over MCP.

---

## Ongoing Maintenance (Owner Operations)

Whenever you pull or commit updates:
1. **If `migrations/` changed:** Run `python -m jobs.admin migrate` before deploying the Worker so every Turso database has the latest schema.
2. **Deploy order:** Always verify checks/tests -> commit and push to `main` -> run `python -m jobs.admin migrate` (if migrations changed) -> run `npm run deploy`.
3. **Useful admin commands (`jobs/admin.py`):**
   * `python -m jobs.admin migrate` - Migrate `wb-control` and all workspace databases.
   * `python -m jobs.admin provision EMAIL "Name"` - Pre-provision a user workspace database.
   * `python -m jobs.admin import EMAIL --db workspace.db --config config.yaml` - One-time import from a legacy local CLI SQLite database.

## AI connections and presets (configuration only)

Open **Settings → AI connections and presets** in the signed-in app, outside Work-only presentation mode. Named connections may share a provider; choose their order in a preset. No preset is selected automatically, and saving credentials, a preset, or a task assignment does not authorize inference or spending.

The settings are available by default. No Worker feature switch is needed. You can save a preset before adding a connection, but a preset needs at least one enabled connection with a saved credential before it can be assigned to a task. To store provider credentials:

1. Select the intended **Worker environment and Control database** first. For local development, configure the existing app against an isolated development Turso group, Control database, credentials, and OAuth setup; the checked-in Wrangler URL is **not** a local database. Never test against a production Control database. Apply the normal app migrations for that isolated installation (including `migrations/control/0004_ai_settings.sql`); see the migration steps above.
2. Set the Worker **secret** `PROVIDER_CREDENTIALS_ENCRYPTION_KEY`: a dedicated, cryptographically random 32-byte key encoded as unpadded base64url (43 characters), distinct from `APP_KEY`. For local `wrangler dev`, use the gitignored repository-root `.dev.vars`. For hosted installations use the intended environment's secret manager. If this Worker and Control database already used this secret, restore the **original** value; do not replace it to fix missing storage. An empty connection list only describes your account, not every account on the same instance. If the instance owner confirms this is the first setup and no AI provider credentials are stored, generate the secret once and keep a secure backup. Never put its value in source control, shell history, support messages or the browser. It is an encryption key, **not** a provider API key.
3. Restart the development Worker (`npm run dev:worker`) and web UI (`npm run dev:web`), or deploy the matching Worker/assets manually in the intended environment. Open the menu, add two named connections and create a preset. For a smoke test use fake provider credentials in the isolated installation; reload to confirm the order. Do not enable a hosted runner, scheduled actions, grants, or budgets to configure this screen.

**Upgrading from `AI_SETTINGS_KEY_V1`:** Before deploying the new Worker and web assets, provision `PROVIDER_CREDENTIALS_ENCRYPTION_KEY` in the same Worker environment with the **exact original value** from your secure backup or secret manager. For local development, rename the binding in your private `.dev.vars` and restart. This changes the Worker secret's name only: the old name is not read by the new Worker or the hosted installation command. Using the same value preserves saved credentials and the hosted installation's pinned key digest; no row migration, re-enrollment, new proof, or key rotation is required for this rename. If you cannot recover the original value, stop rather than generating a replacement or overwriting provider credentials.

A credential storage warning is not a network failure. Without the Worker secret, owners cannot add, edit, or re-enable connections. They can still disable or delete existing connections, manage presets, and set or clear assignments for eligible presets. Storage setup is separate from runtime authorization; saving settings alone never runs a provider. If the endpoint is missing, check that the web and Worker versions match. For a read error, retry and check connectivity, the Control database binding and applied migrations. Never rotate keys or enable runtime to clear a read error.

**Offline verification (required in CI; no accounts or provider credentials needed).** From the repository root with the project's Node dependencies installed, run `npm run gen` then `npx --no-install vite build --config web/vite.config.ts`. With Python Playwright and its Chromium browser installed, run `python scripts/smoke/ai-settings.py` (optional `CHROMIUM_BIN` points to an installed Chromium). This uses the built UI, the real Worker route and disposable in-memory databases; it does not load your environment bindings, contact providers, deploy, or keep its test connections.
