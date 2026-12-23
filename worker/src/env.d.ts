// Optional secrets for Telegram bot notifications.
interface Env {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
}

// Encrypts saved provider credentials. Does not grant inference or spending.
interface Env {
  PROVIDER_CREDENTIALS_ENCRYPTION_KEY?: string;
}
