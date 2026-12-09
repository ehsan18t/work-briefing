from __future__ import annotations

from pathlib import Path
from typing import Any

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from googleapiclient.discovery import build


def get_credentials(config: dict[str, Any]) -> Credentials:
    """
    Loads OAuth2 credentials from token.json, refreshes automatically when expired,
    and triggers a browser login only on first run or when config scopes change.
    The hosted job passes `auth.broker` instead, a callable returning broker credentials.
    """
    auth_cfg = config["auth"]
    if callable(auth_cfg.get("broker")):
        return auth_cfg["broker"]()
    creds_path = Path(auth_cfg["credentials_file"])
    token_path = Path(auth_cfg["token_file"])
    scopes: list[str] = list(auth_cfg["scopes"])

    creds: Credentials | None = None
    if token_path.exists():
        # Passing scopes here would overwrite the granted ones and hide a scope change.
        creds = Credentials.from_authorized_user_file(str(token_path))
        if creds and not creds.has_scopes(scopes):
            print("[auth] Scopes changed in config.yaml, re-authorizing...")
            creds = None

    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            try:
                creds.refresh(Request())
            except Exception as exc:
                print(f"[auth] Token refresh failed ({exc}), starting fresh login...")
                creds = None

        if not creds:
            if not creds_path.exists():
                raise FileNotFoundError(
                    f"OAuth credentials file not found at '{creds_path}'. "
                    "Download your Desktop App OAuth JSON from Google Cloud Console "
                    "and place it there."
                )
            flow = InstalledAppFlow.from_client_secrets_file(str(creds_path), scopes)
            creds = flow.run_local_server(port=0)

        token_path.parent.mkdir(parents=True, exist_ok=True)
        token_path.write_text(creds.to_json(), encoding="utf-8")

    return creds


def build_service(creds: Credentials, api_name: str, version: str) -> Any:
    return build(api_name, version, credentials=creds, cache_discovery=False)
