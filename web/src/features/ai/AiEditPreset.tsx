import { Button, Group, NativeSelect, Stack, Text, TextInput } from "@mantine/core";
import type { AiConnection, AiPreset, AiPresetDraft } from "../../../../shared/ai";
import { connectionTitle, validLabel } from "./editorOptions";
import { useEditPreset } from "./hooks/useAiEdits";
export function AiEditPreset({
  preset,
  connections,
  save,
  busy,
}: {
  preset: AiPreset;
  connections: readonly AiConnection[];
  busy: boolean;
  save: (draft: AiPresetDraft) => void;
}) {
  const e = useEditPreset(preset, connections);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (validLabel(e.name)) save({ name: e.name.trim(), connection_ids: e.ids });
      }}
    >
      <Stack>
        <TextInput
          label="Preset name"
          required
          maxLength={80}
          value={e.name}
          onChange={(event) => e.setName(event.currentTarget.value)}
        />
        <NativeSelect
          label="Add a connection"
          value={e.candidate}
          onChange={(event) => e.setCandidate(event.currentTarget.value)}
        >
          <option value="">Choose a connection</option>
          {e.options.map((c) => (
            <option key={c.id} value={c.id}>
              {connectionTitle(c, connections)}
            </option>
          ))}
        </NativeSelect>
        <Button type="button" variant="default" disabled={!e.candidate || e.ids.length >= 32} onClick={e.add}>
          Append to order
        </Button>
        <ol aria-label="Preset order" className="tw:list-decimal tw:space-y-3 tw:ps-6">
          {e.ids.map((id, i) => {
            const c = connections.find((item) => item.id === id);
            const label = c ? connectionTitle(c, connections) : "Unavailable connection";
            return (
              <li key={id}>
                <Text>
                  {label}
                  {c?.deleted ? " (deleted)" : ""}
                </Text>
                <Group gap="xs">
                  <Button
                    type="button"
                    variant="default"
                    aria-label={`Move ${label} earlier`}
                    disabled={i === 0}
                    onClick={() => e.move(id, -1)}
                  >
                    Earlier
                  </Button>
                  <Button
                    type="button"
                    variant="default"
                    aria-label={`Move ${label} later`}
                    disabled={i === e.ids.length - 1}
                    onClick={() => e.move(id, 1)}
                  >
                    Later
                  </Button>
                  <Button
                    type="button"
                    variant="subtle"
                    aria-label={`Remove ${label} from preset`}
                    onClick={() => e.remove(id)}
                  >
                    Remove
                  </Button>
                </Group>
              </li>
            );
          })}
        </ol>
        <Button type="submit" loading={busy} disabled={!validLabel(e.name)}>
          Save preset changes
        </Button>
      </Stack>
    </form>
  );
}
