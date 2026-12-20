import {
  AI_PROTOCOLS,
  type AiConnection,
  type AiModelOption,
  type AiProtocol,
  type AiProvider,
} from "../../../../shared/ai.ts";

export const providerLabels: Record<AiProvider, string> = {
  gemini: "Google Gemini",
  xai: "xAI",
  cloudflare: "Cloudflare Workers AI",
  opencode_console: "OpenCode Console (metered, not Go)",
  deepseek: "DeepSeek",
};

export const protocolLabels: Record<AiProtocol, string> = {
  generate_content: "Generate Content",
  chat_completions: "Chat Completions",
  responses: "Responses",
};

export function supportedCatalog(rows: readonly AiModelOption[]) {
  return rows.filter(
    (row) =>
      Object.hasOwn(AI_PROTOCOLS, row.provider) &&
      AI_PROTOCOLS[row.provider].some((protocol) => protocol === row.protocol) &&
      row.model.trim(),
  );
}

export function validLabel(value: string) {
  return !!value.trim() && value.trim().length <= 80 && !/[\p{Cc}\p{Cf}]/u.test(value);
}

export function connectionTitle(connection: AiConnection, connections: readonly AiConnection[]) {
  const label = (item: AiConnection) =>
    `${item.name} · ${providerLabels[item.provider]} · ${item.model} · ${protocolLabels[item.protocol]}`;
  const title = label(connection);
  // Equally named, otherwise identical connections are still independent identities.
  const distinct = connections.some((c) => !c.deleted && c.id !== connection.id && label(c) === title)
    ? `${title} · ${connection.id}`
    : title;
  return `${distinct}${!connection.enabled ? " (disabled)" : !connection.key_set ? " (no key set)" : ""}`;
}

export function moveConnection(ids: readonly string[], id: string, delta: -1 | 1) {
  const index = ids.indexOf(id);
  const dest = index + delta;
  const result = [...ids];
  if (index < 0 || dest < 0 || dest >= ids.length) return result;
  result.splice(index, 1);
  result.splice(dest, 0, id);
  return result;
}
