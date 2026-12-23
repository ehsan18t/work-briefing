import { Button, Checkbox, Group, NativeSelect, PasswordInput, Stack, Text, TextInput } from "@mantine/core";
import type { AiConnection, AiConnectionDraft, AiModelOption } from "../../../../shared/ai";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { protocolLabels, providerLabels } from "./editorOptions";
import { useEditConnection } from "./hooks/useAiEdits";

export function AiEditConnection({
  connection,
  catalog,
  save,
  onCancel,
  busy,
}: {
  connection: AiConnection;
  catalog: readonly AiModelOption[];
  busy: boolean;
  save: (draft: AiConnectionDraft) => void;
  onCancel?: () => void;
}) {
  const e = useEditConnection(connection, catalog);
  return (
    <form
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        const d = e.draft();
        if (d) save(d);
      }}
    >
      <Stack gap="sm">
        <TextInput
          label="Connection name"
          required
          maxLength={80}
          disabled={busy}
          error={e.nameError}
          value={e.name}
          onChange={(event) => e.setName(event.currentTarget.value)}
        />
        <FieldGroup>
          <NativeSelect
            required
            label="Provider"
            value={e.provider}
            disabled={busy || !e.providers.length}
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
            disabled={busy || !e.models.length}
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
              disabled={busy}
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
        {e.route?.provider === "cloudflare" && (
          <TextInput
            label="Cloudflare account ID"
            description="32 hexadecimal characters"
            required
            pattern="[a-fA-F0-9]{32}"
            maxLength={32}
            disabled={busy}
            value={e.account}
            onChange={(event) => e.chooseAccount(event.currentTarget.value)}
          />
        )}
        <PasswordInput
          autoComplete="off"
          ref={e.key}
          spellCheck={false}
          autoCapitalize="none"
          disabled={busy}
          label="Replacement API key"
          description={
            e.keyRequired ? "Required when changing provider or account." : "Leave blank to keep the saved key."
          }
          required={e.keyRequired}
          maxLength={8192}
          visibilityToggleButtonProps={{ "aria-label": "Show replacement API key" }}
        />
        <Checkbox
          label="Enable this connection for use in presets"
          disabled={busy}
          checked={e.enabled}
          onChange={(event) => e.setEnabled(event.currentTarget.checked)}
        />
        {e.error && (
          <Text role="alert" c="danger" size="sm">
            {e.error}
          </Text>
        )}
        <Group justify="flex-end" gap="xs" mt="xs">
          {onCancel && (
            <Button type="button" variant="default" disabled={busy} onClick={onCancel}>
              Cancel
            </Button>
          )}
          <Button type="submit" loading={busy} disabled={!e.route || Boolean(e.nameError)}>
            Save connection changes
          </Button>
        </Group>
      </Stack>
    </form>
  );
}
