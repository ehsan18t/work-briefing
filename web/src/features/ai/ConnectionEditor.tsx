import { Button, Checkbox, Group, NativeSelect, PasswordInput, Stack, Text, TextInput } from "@mantine/core";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { protocolLabels, providerLabels } from "./editorOptions";
import { useConnectionEditor } from "./hooks/useConnectionEditor";
import type { ConnectionEditorProps } from "./types/editors";

/** Standalone settings form. Mount inside a dialog or beside (not inside) other forms. */
export function ConnectionEditor(props: ConnectionEditorProps) {
  const e = useConnectionEditor(props);
  const keyLabel =
    e.provider === "opencode_console"
      ? "OpenCode Console service-account key"
      : e.provider === "cloudflare"
        ? "Scoped API token"
        : "API key";
  const keyDescription =
    e.provider === "opencode_console"
      ? "Models-only key. Write-only, encrypted at rest, and cleared before saving."
      : "Write-only, encrypted at rest, and never shown again after saving.";

  return (
    <form aria-label="Add AI connection" autoComplete="off" onSubmit={e.submit}>
      <Stack gap="sm">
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
          {e.protocols.length > 1 && (
            <NativeSelect
              required
              label="API format"
              value={e.protocol}
              disabled={e.save.pending}
              onChange={(event) => e.setProtocol(event.currentTarget.value)}
            >
              {e.protocols.map((p) => (
                <option key={p} value={p}>
                  {protocolLabels[p]}
                </option>
              ))}
            </NativeSelect>
          )}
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
        <PasswordInput
          ref={e.keyInput}
          required
          autoComplete="off"
          spellCheck={false}
          autoCapitalize="none"
          maxLength={8192}
          disabled={e.save.pending || !e.provider}
          label={keyLabel}
          description={keyDescription}
          visibilityToggleButtonProps={{ "aria-label": "Show API key" }}
        />
        <Checkbox
          label="Enable this connection for use in presets"
          disabled={e.save.pending}
          checked={e.enabled}
          onChange={(event) => e.setEnabled(event.currentTarget.checked)}
        />
        {!e.providers.length && (
          <Text size="sm" c="dimmed">
            No supported models are available.
          </Text>
        )}
        {e.save.error && (
          <Text role="alert" c="danger" size="sm">
            {e.save.error}
          </Text>
        )}
        <Group justify="flex-end" gap="xs" mt="xs">
          {props.onCancel && (
            <Button type="button" variant="default" disabled={e.save.pending} onClick={props.onCancel}>
              Cancel
            </Button>
          )}
          <Button type="submit" loading={e.save.pending} disabled={!e.providers.length}>
            Save connection
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
