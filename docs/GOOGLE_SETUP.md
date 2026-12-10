# Google Cloud & OAuth Setup Guide

This guide walks you through setting up a Google Cloud project so Work Briefing can read your Gmail, Google Calendar, Google Chat, Google Drive, and Google Docs using read-only OAuth 2.0 permissions.

Follow **Steps 1 to 3** for every setup, then choose **Step 4A (Hosted Web App)** or **Step 4B (Local CLI)** depending on how you run Work Briefing.

---

## Step 1: Create or Select a Google Cloud Project

1. Open [Google Cloud Console](https://console.cloud.google.com/) and sign in with your Google Workspace account (or the Google account that owns the project).
2. Click the **project dropdown** in the top navigation bar, then click **New Project**.
3. Enter a project name (for example, `work-briefing`), click **Create**, and make sure the new project is selected in the top bar.

---

## Step 2: Enable the 5 Required Workspace APIs

Open the left navigation menu and go to **APIs & Services -> Library**. Search for and click **Enable** on each of these 5 APIs:

1. **Gmail API** (`gmail.googleapis.com`)
2. **Google Calendar API** (`calendar-json.googleapis.com`)
3. **Google Chat API** (`chat.googleapis.com`)
4. **Google Drive API** (`drive.googleapis.com`)
5. **Google Docs API** (`docs.googleapis.com`)

### Mandatory One-Time Configuration for Google Chat API

Even though Work Briefing reads your messages with personal OAuth (not as a Chat bot), Google rejects Google Chat API calls until you save a minimal app configuration once:

1. Go to **APIs & Services -> Enabled APIs & services**, then click **Google Chat API**.
2. Open the **Configuration** tab.
3. Fill in the required fields:
   * **App name:** `Work Briefing`
   * **Avatar URL:** `https://developers.google.com/chat/images/quickstart-app-avatar.png`
   * **Description:** `Personal daily briefing sync`
4. Leave **Interactive features** turned off and click **Save**.

---

## Step 3: Configure Google Auth Platform (Consent Screen & Scopes)

In Google Cloud Console, open the left menu and go to **Google Auth Platform** (previously called *OAuth consent screen*).

### 3.1 Branding
1. Open **Google Auth Platform -> Branding**.
2. Fill in **App name** (for example, `Work Briefing`), **User support email**, and **Developer contact information**, then click **Save**.

### 3.2 Audience (User Type & Publishing Status)
1. Open **Google Auth Platform -> Audience**.
2. Choose the right **User type** for your situation:
   * **Internal (best if available on your Google Workspace domain):** Only users in your organization can sign in, Google never shows an "unverified app" warning, and refresh tokens do not expire after 7 days.
   * **External:** Use this if your organization does not allow Internal apps or if you use a personal Gmail account.
     * **Important for Hosted Mode:** If you leave an External app in **Testing** mode, Google expires refresh tokens every **7 days**, which breaks unattended background refreshes and live calendar sync.
     * Under **Publishing status**, click **Publish app** (you do not need to submit for Google verification for a personal/small-group app). When signing in, click **Advanced -> Go to Work Briefing (unsafe)** on Google's unverified-app screen once.

### 3.3 Data Access (Scopes)
1. Open **Google Auth Platform -> Data Access** and click **Add or remove scopes**.
2. Add these 6 **read-only** scopes (Work Briefing never sends emails, edits docs, or modifies calendar events):
   * `https://www.googleapis.com/auth/gmail.readonly`
   * `https://www.googleapis.com/auth/calendar.readonly`
   * `https://www.googleapis.com/auth/chat.spaces.readonly`
   * `https://www.googleapis.com/auth/chat.messages.readonly`
   * `https://www.googleapis.com/auth/drive.readonly`
   * `https://www.googleapis.com/auth/documents.readonly`
3. Click **Update**, then **Save**.

---

## Step 4A: Create a Web Application Client (Hosted Cloudflare Worker)

Use this option if you are deploying the hosted Work Briefing web app on Cloudflare Workers.

1. Go to **Google Auth Platform -> Clients** and click **Create client**.
2. For **Application type**, select **Web application**.
3. Give it a name (for example, `Work Briefing Web`).
4. Under **Authorized redirect URIs**, click **Add URI** and add:
   * `https://<your-worker-name>.<your-subdomain>.workers.dev/auth/google/callback`
   * `http://localhost:8787/auth/google/callback` *(optional, for local `wrangler dev` testing)*
5. Click **Create**.
6. Copy the **Client ID** and **Client secret** immediately (Google only displays the full secret once):
   * Save them as `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in your local `.env` and set them on your Cloudflare Worker with `wrangler secret put` (see [Self-Hosting & Deployment Setup](CREDENTIALS_SETUP.md)).

> Note: Newly added redirect URIs in Google Cloud can take 5 minutes to a few hours to propagate.

---

## Step 4B: Create a Desktop App Client (Local CLI Only)

Use this option if you are running `python app.py` directly on your computer without the hosted Worker.

1. Go to **Google Auth Platform -> Clients** and click **Create client**.
2. For **Application type**, select **Desktop app** (do not choose *Web application*).
3. Give it a name (for example, `Work Briefing CLI`) and click **Create**.
4. Click **Download JSON**, rename the downloaded file to `credentials.json`, and place it in the root of this repository (`work-briefing/credentials.json`).
   * `credentials.json` and `token.json` are already listed in `.gitignore` so they are never committed.
5. Verify authentication with a quick 2-day test sync:
   ```bash
   python app.py backfill --days 2
   ```
   Your browser will open once to approve the read-only scopes and save `token.json` locally.

---

## Troubleshooting

| Symptom | Cause and Fix |
| :--- | :--- |
| `403 ... API has not been used in project ... or it is disabled` | Enable the named API in **APIs & Services -> Library** (Step 2) and wait about 30 seconds. |
| `redirect_uri_mismatch` | **Hosted mode:** Make sure the exact `/auth/google/callback` URL is listed under **Authorized redirect URIs** in your **Web application** client (no trailing slash, exact `https://` host). **Local CLI:** Make sure you created a **Desktop app** client, not a Web application client. |
| `403` or `404` from Google Chat API | Complete the one-time **Google Chat API -> Configuration** setup in Step 2. |
| Google disconnects after 7 days | Your External OAuth app is still in **Testing** mode. Open **Google Auth Platform -> Audience** and click **Publish app** (Step 3.2), then reconnect Google in **Settings -> Connections**. |
| `[drive] ... not shared with your account or deleted (HTTP 404)` | Normal: a calendar invite has an attached Doc that was deleted or never shared with you. Work Briefing safely skips it and still checks any other Docs attached to the same meeting. |
| Chat messages show raw `users/...` IDs instead of names | Your Workspace directory restricts display-name lookups via the Chat API. Map key colleagues under **Settings -> Sources -> Chat -> User name overrides** (or `chat.user_name_overrides` in `config.yaml`). |
| `403 rateLimitExceeded` on Gmail | Handled automatically with quota pacing and exponential backoff. If large backfills still retry often, lower **Gmail -> Max units per minute** in Settings (for example, from `4500` to `3500`). |
