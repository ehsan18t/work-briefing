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

export function connectionMeta(connection: Pick<AiConnection, "provider" | "model" | "protocol">) {
  const base = `${providerLabels[connection.provider]} · ${connection.model}`;
  return AI_PROTOCOLS[connection.provider].length > 1 ? `${base} · ${protocolLabels[connection.protocol]}` : base;
}

export function connectionDisplayName(connection: AiConnection, connections: readonly AiConnection[]) {
  const duplicate = connections.some(
    (c) =>
      !c.deleted &&
      c.id !== connection.id &&
      c.name === connection.name &&
      c.provider === connection.provider &&
      c.model === connection.model &&
      c.protocol === connection.protocol,
  );
  return duplicate ? `${connection.name} · ${connection.id.slice(0, 8)}` : connection.name;
}

export function connectionTitle(connection: AiConnection, connections: readonly AiConnection[]) {
  const label = (item: AiConnection) => `${item.name} · ${connectionMeta(item)}`;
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
