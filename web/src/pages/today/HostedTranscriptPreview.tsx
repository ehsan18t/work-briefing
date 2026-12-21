import { List, Stack, Text, Title } from "@mantine/core";
import type { Preview } from "../../../../shared/ai_preview";

export function HostedTranscriptPreview({ preview: p }: { preview: Preview }) {
  return (
    <Stack gap="xs">
      <Title order={3}>Where this transcript can go</Title>
      <Text>
        {p.source_label} · revision {p.source_revision}
      </Text>
      <Text>Preset: {p.preset_name ? `${p.preset_name} · revision ${p.preset_revision}` : "None assigned"}</Text>
      <Text size="sm">
        Data: {p.required_data_classes.map((c) => c.replaceAll("_", " ")).join(", ")}. Possible fields:{" "}
        {p.possible_fields.join("; ")}.
      </Text>
      <List type="ordered" spacing="xs" aria-label="Destinations in fallback order">
        {p.candidates.map((c) => (
          <List.Item key={c.connection_id}>
            <Text fw={600}>
              {c.name}
              {p.candidates.some((other) => other.connection_id !== c.connection_id && other.name === c.name)
                ? ` (${c.connection_id})`
                : ""}{" "}
              · {c.provider} / {c.model}
            </Text>
            <Text size="sm">
              {c.protocol} · Account: {c.account_pool_label ?? "unverified"} · Upstream:{" "}
              {c.upstream_label ?? "unverified"}
            </Text>
            <Text size="sm">
              {c.status === "eligible" ? "Eligible" : `Skipped: ${c.status.replaceAll("_", " ")}`} · Billing:{" "}
              {c.billing.replaceAll("_", " ")} · Terms: {c.terms}
            </Text>
          </List.Item>
        ))}
      </List>
      {p.capability !== "ready_to_confirm" && (
        <Text role="status">Cannot start: {p.capability.replaceAll("_", " ")}.</Text>
      )}
      <Text size="sm">
        Only eligible destinations above may receive this transcript, in the order shown. Paid routes are excluded. This
        installation makes at most two attempts per run and may stop after the first. Your saved preset is unchanged.
      </Text>
    </Stack>
  );
}
