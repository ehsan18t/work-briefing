// Dedicated opt-in and database capabilities, not login, runner or group credentials.
interface Env {
  AI_HOSTED_RUNTIME?: string;
  AI_HOSTED_INSTALLATION_SHA256?: string;
  AI_HOSTED_CONTROL_TOKEN?: string;
  AI_HOSTED_DELEGATION_KEY_V1?: string;
  AI_HOSTED_RECEIPT_KEY_V1?: string;
}
