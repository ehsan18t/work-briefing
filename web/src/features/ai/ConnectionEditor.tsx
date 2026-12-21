import { Button, Checkbox, Group, NativeSelect, Stack, Text, TextInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { Section } from "../settings/Section";
import { protocolLabels, providerLabels } from "./editorOptions";
import { useConnectionEditor } from "./hooks/useConnectionEditor";
import type { ConnectionEditorProps } from "./types/editors";

/** Standalone settings form. Mount beside (not inside) other forms. */
export function ConnectionEditor(props: ConnectionEditorProps) {
  const e = useConnectionEditor(props);
  const keyLabel =
    e.provider === "opencode_console"
      ? "Models-only OpenCode Console service-account key"
      : e.provider === "cloudflare"
        ? "Scoped API token"
        : "API key";
  return (
    <Section title="Add AI connection">
      <form aria-label="Add AI connection" autoComplete="off" onSubmit={e.submit}>
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            Save a named connection for use in presets. You can save the same provider, model or key more than once.
          </Text>
          <TextInput
            required
            maxLength={80}
            disabled={e.save.pending}
            label="Connection name"
            placeholder="e.g. Work Gemini"
            value={e.name}
            onChange={(event) => e.setName(event.currentTarget.value)}
          />
          <FieldGroup>
            <NativeSelect
              required
              label="Provider"
              value={e.provider}
              disabled={e.save.pending || !e.providers.length}
              onChange={(event) => e.chooseProvider(event.currentTarget.value)}
            >
              <option value="">Choose a provider</option>
              {e.providers.map((p) => (
                <option key={p} value={p}>
                  {providerLabels[p]}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              required
              label="Model"
              value={e.model}
              disabled={e.save.pending || !e.models.length}
              onChange={(event) => e.chooseModel(event.currentTarget.value)}
            >
              <option value="">Choose a model</option>
              {e.models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              required
              label="Protocol"
              value={e.protocol}
              disabled={e.save.pending || !e.protocols.length}
              onChange={(event) => e.setProtocol(event.currentTarget.value)}
            >
              <option value="">Choose a protocol</option>
              {e.protocols.map((p) => (
                <option key={p} value={p}>
                  {protocolLabels[p]}
                </option>
              ))}
            </NativeSelect>
          </FieldGroup>
          {e.provider === "cloudflare" && (
            <TextInput
              required
              label="Cloudflare account ID"
              description="32 hexadecimal characters"
              maxLength={32}
              disabled={e.save.pending}
              value={e.account}
              onChange={(event) => e.chooseAccount(event.currentTarget.value)}
            />
          )}
          <TextInput
            ref={e.keyInput}
            required
            type="password"
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            maxLength={8192}
            disabled={e.save.pending || !e.protocol}
            label={keyLabel}
            description="Write-only. Cleared from this form before the save request is sent."
          />
          <Checkbox
            label="Enable this connection for use in presets"
            description="Saving never assigns a preset or runs a model."
            disabled={e.save.pending}
            checked={e.enabled}
            onChange={(event) => e.setEnabled(event.currentTarget.checked)}
          />
          {!e.providers.length && <Text size="sm">No supported models are available.</Text>}
          {e.save.error && (
            <Text role="alert" c="danger" size="sm">
              {e.save.error}
            </Text>
          )}
          <Text role="status" size="sm">
            {e.save.notice}
          </Text>
          <Group>
            <Button type="submit" loading={e.save.pending} disabled={!e.providers.length}>
              Save connection
            </Button>
          </Group>
        </Stack>
      </form>
    </Section>
  );
}
