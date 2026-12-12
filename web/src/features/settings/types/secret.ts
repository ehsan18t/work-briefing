export type Secret =
  | { title: "Bot key" | "BRIEFING_JOB_KEY"; value: string }
  | { title: "TURSO_AUTH_TOKEN"; value: string; url: string; expires: string; revokeOthers: boolean };
