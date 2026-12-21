// Optional secrets for Telegram bot notifications and Gemini Flash Lite message/voice parsing.
interface Env {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  GEMINI_API_KEY?: string;
}

// Opt-in for configuring hosted AI only. Neither binding grants inference or spending.
interface Env {
  AI_SETTINGS_CONFIG?: string;
  AI_SETTINGS_KEY_V1?: string;
}
