// Optional secrets for Telegram bot notifications and Gemini Flash Lite message/voice parsing.
interface Env {
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  GEMINI_API_KEY?: string;
}
