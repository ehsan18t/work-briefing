import { Button, NativeSelect, Stack, Text, TextInput } from "@mantine/core";
import type { AiConnection, AiConnectionDraft, AiModelOption } from "../../../../shared/ai";
import { protocolLabels, providerLabels } from "./editorOptions";
import { useEditConnection } from "./hooks/useAiEdits";

export function AiEditConnection({
  connection,
  catalog,
  save,
  busy,
}: {
  connection: AiConnection;
  catalog: readonly AiModelOption[];
  busy: boolean;
  save: (draft: AiConnectionDraft) => void;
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
      <Stack>
        <TextInput
          label="Connection name"
          required
          maxLength={80}
          error={e.nameError}
          value={e.name}
          onChange={(event) => e.setName(event.currentTarget.value)}
        />
        <NativeSelect
          required
          label="Provider, model and protocol"
          value={e.idx}
          onChange={(event) => e.choose(event.currentTarget.value)}
        >
          {!e.route && <option value="-1">Choose a supported combination</option>}
          {catalog.map((o, i) => (
            <option key={JSON.stringify(o)} value={String(i)}>
              {providerLabels[o.provider]} · {o.model} · {protocolLabels[o.protocol]}
            </option>
          ))}
        </NativeSelect>
        {e.route?.provider === "cloudflare" && (
          <TextInput
            label="Cloudflare account ID"
            required
            pattern="[a-fA-F0-9]{32}"
            maxLength={32}
            value={e.account}
            onChange={(event) => e.chooseAccount(event.currentTarget.value)}
          />
        )}
        <TextInput
          type="password"
          autoComplete="off"
          ref={e.key}
          spellCheck={false}
          autoCapitalize="none"
          label="Replacement credential"
          description={e.keyRequired ? "Required for this provider or account." : "Leave blank to keep the stored key."}
          required={e.keyRequired}
          pattern="[!-~]{1,8192}"
          maxLength={8192}
        />
        <Text size="sm">No provider is contacted when you save.</Text>
        <Button type="submit" loading={busy} disabled={!e.route || Boolean(e.nameError)}>
          Save connection changes
        </Button>
      </Stack>
    </form>
  );
}
