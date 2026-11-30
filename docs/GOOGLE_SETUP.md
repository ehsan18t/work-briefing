# Google Cloud & Workspace OAuth 2.0 Setup Guide

This guide walks through creating the Google Cloud project, enabling the required Workspace APIs, and generating `credentials.json` for **Work Briefing**.

---

## Step 1: Create or Select a Google Cloud Project

1. Open the [Google Cloud Console](https://console.cloud.google.com/).
2. Sign in with your **Google Workspace account**.
3. Click the project selector at the top left → **New Project** (e.g., `work-briefing`), then select that project.

---

## Step 2: Enable the 5 Required APIs

Go to **APIs & Services → Library** and click **Enable** on each of these five APIs:

1. **Gmail API** (`gmail.googleapis.com`)
2. **Google Calendar API** (`calendar-json.googleapis.com`)
3. **Google Chat API** (`chat.googleapis.com`)
4. **Google Drive API** (`drive.googleapis.com`)
5. **Google Docs API** (`docs.googleapis.com`)

### Mandatory Extra Step for Google Chat API
Even though this tool reads your own messages via personal OAuth (not a bot), Google Chat API rejects requests until its basic Configuration stub is saved once:
1. Go to **Google Chat API → Manage → Configuration**.
2. Fill in:
   * **App name:** `Work Briefing`
   * **Avatar URL:** `https://developers.google.com/chat/images/quickstart-app-avatar.png`
   * **Description:** `Personal daily briefing sync`
3. Leave interactive/connection settings disabled and click **Save**.

---

## Step 3: Configure the OAuth Consent Screen

1. Go to **APIs & Services → OAuth consent screen** (or **Google Auth Platform → Branding / Audience**).
2. Choose **User Type**:
   * **Internal (Strongly Recommended for Google Workspace):** Restricted to your company domain, requires no Google verification, and **refresh tokens do not expire every 7 days**.
   * **External (Testing):** Only choose this if your Workspace disallows Internal apps. Add your email under **Test users**. *(Note: Google expires refresh tokens every 7 days for External apps in Testing mode, so `auth.py` will simply reopen your browser to re-approve when that happens.)*
3. Under **Data Access / Scopes**, ensure these 6 read-only scopes are allowed (all are strictly read-only: the app never modifies or sends anything in your Workspace):
   * `https://www.googleapis.com/auth/gmail.readonly`
   * `https://www.googleapis.com/auth/calendar.readonly`
   * `https://www.googleapis.com/auth/chat.spaces.readonly`
   * `https://www.googleapis.com/auth/chat.messages.readonly`
   * `https://www.googleapis.com/auth/drive.readonly`
   * `https://www.googleapis.com/auth/documents.readonly`

---

## Step 4: Create Desktop App Credentials (`credentials.json`)

1. Go to **APIs & Services → Credentials** (or **Google Auth Platform → Clients**).
2. Click **Create Credentials → OAuth client ID**.
3. Set **Application type** to **Desktop app** (do *not* choose Web application).
4. Give it a name (e.g., `work-briefing-cli`) and click **Create**.
5. Click **Download JSON**, rename the file to `credentials.json`, and place it in `work-briefing/credentials.json`.

### Expected `credentials.json` Format

```json
{
  "installed": {
    "client_id": "YOUR_PROJECT_NUMBER-xxxx.apps.googleusercontent.com",
    "project_id": "your-gcp-project-id",
    "auth_uri": "https://accounts.google.com/o/oauth2/auth",
    "token_uri": "https://oauth2.googleapis.com/token",
    "auth_provider_x509_cert_url": "https://www.googleapis.com/oauth2/v1/certs",
    "client_secret": "GOCSPX-xxxxxxxxxxxxxxxxxxxxxxxxxxxx",
    "redirect_uris": [
      "http://localhost"
    ]
  }
}
```

#### What Each Field Does
* **`"installed"`:** Identifies this as a local Desktop/CLI OAuth client.
* **`client_id` / `project_id` / `client_secret`:** Unique to your Google Cloud project (keep `client_secret` private).
* **`auth_uri`:** Google's consent page opened in your browser on first login.
* **`token_uri`:** Endpoint used by `connectors/auth.py` to exchange the login code for `token.json` and silently refresh expired access tokens in the background.
* **`auth_provider_x509_cert_url`:** Standard Google public certificate metadata bundled by Cloud Console (leave as-is).
* **`redirect_uris` (`http://localhost`):** Allows `run_local_server(port=0)` to catch the OAuth redirect code automatically on a temporary local port.

---

## Step 5: Verify Authentication & Protect Secrets

1. Ensure your `.gitignore` excludes sensitive/local files:
   ```gitignore
   .venv/
   .env
   credentials.json
   token.json
   workspace.db
   backups/
   exports/
   __pycache__/
   ```
2. Run a quick 2-day test sync:
   ```bash
   python app.py backfill --days 2
   ```
   Your browser will open once to approve the 6 read-only scopes, save `token.json` locally, and sync your Google sources, plus GitHub and Jira if configured.

---

## Troubleshooting

| Symptom | Cause & Fix |
| :--- | :--- |
| `403 ... API has not been used in project ... or it is disabled` | Enable the named API in Google Cloud Console (Step 2) and wait ~30 seconds. |
| `redirect_uri_mismatch` | You created a **Web application** client instead of a **Desktop app** client. Recreate as **Desktop app** (Step 4). |
| `403` / `404` on Google Chat API | Complete the minimal **Google Chat API → Configuration** stub (Step 2). |
| `[drive] Info: Calendar-linked Doc could not be read (HTTP 404)` | Normal: a Calendar invite references a Doc that was deleted or not shared with your Google account. Safely skipped. |
| `[chat] Tip: sender IDs had no display name` | Workspace Directory hides some display names via Chat API. Add key colleagues (like your manager) under `chat.user_name_overrides` in `config.yaml`. |
| `403 rateLimitExceeded` on Gmail | Handled automatically by `QuotaPacer` + exponential backoff. If you still see retries during huge backfills, lower `gmail.max_units_per_minute` in `config.yaml` (e.g., from `4500` to `3500`). |
