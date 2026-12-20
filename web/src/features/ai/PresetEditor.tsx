import { Button, Group, NativeSelect, Stack, Text, TextInput } from "@mantine/core";
import { Section } from "../settings/Section";
import { connectionTitle } from "./editorOptions";
import { usePresetEditor } from "./hooks/usePresetEditor";
import type { PresetEditorProps } from "./types/editors";

/** Standalone form to create a preset, not an activation control. */
export function PresetEditor(props: PresetEditorProps) {
  const e = usePresetEditor(props);
  return (
    <Section title="New AI preset">
      <form aria-label="New AI preset" onSubmit={e.submit}>
        <Stack gap="sm">
          <Text size="sm" c="dimmed">
            Choose the first connection to try, then add fallbacks in the order you want. Saving doesn't assign this
            preset to a task.
          </Text>
          <TextInput
            required
            maxLength={80}
            label="Preset name"
            placeholder="e.g. Morning briefing"
            disabled={e.save.pending}
            value={e.name}
            onChange={(event) => e.setName(event.currentTarget.value)}
          />
          <NativeSelect
            ref={e.picker}
            label="Saved connection"
            description={
              e.available.length
                ? "Choose a connection, then add it to the order."
                : "No more saved connections to add."
            }
            value={e.selection?.id ?? ""}
            disabled={e.save.pending}
            onChange={(event) => e.setCandidate(event.currentTarget.value)}
          >
            <option value="">Choose a saved connection</option>
            {e.available.map((c) => (
              <option key={c.id} value={c.id}>
                {connectionTitle(c, e.saved)}
              </option>
            ))}
          </NativeSelect>
          <Group>
            <Button
              variant="light"
              type="button"
              disabled={e.save.pending || !e.selection || e.order.length >= 32}
              onClick={e.add}
            >
              Add to order
            </Button>
          </Group>
          {e.order.length === 32 && <Text size="sm">This preset has reached its 32-connection limit.</Text>}
          {e.order.length ? (
            <ol aria-label="Fallback order" className="tw:list-decimal tw:space-y-3 tw:ps-6">
              {e.order.map((id, i) => {
                const connection = e.saved.find((c) => c.id === id);
                const label = connection ? connectionTitle(connection, e.saved) : "Unavailable connection";
                const target = `${label}, position ${i + 1}`;
                return (
                  <li key={id}>
                    <Text size="sm">{label}</Text>
                    <Group gap="xs" mt="xs">
                      <Button
                        variant="light"
                        type="button"
                        aria-label={`Move ${target} up`}
                        aria-disabled={i === 0}
                        {...(i === 0 ? { "data-disabled": true } : {})}
                        disabled={e.save.pending}
                        onClick={() => e.move(id, -1)}
                      >
                        Move up
                      </Button>
                      <Button
                        variant="light"
                        type="button"
                        aria-label={`Move ${target} down`}
                        aria-disabled={i === e.order.length - 1}
                        {...(i === e.order.length - 1 ? { "data-disabled": true } : {})}
                        disabled={e.save.pending}
                        onClick={() => e.move(id, 1)}
                      >
                        Move down
                      </Button>
                      <Button
                        variant="subtle"
                        color="danger"
                        type="button"
                        aria-label={`Remove ${target}`}
                        disabled={e.save.pending}
                        onClick={() => e.remove(id)}
                      >
                        Remove
                      </Button>
                    </Group>
                  </li>
                );
              })}
            </ol>
          ) : (
            <Text size="sm">No connections selected. You can save an empty draft, but it can't run.</Text>
          )}
          {e.missing && (
            <Text size="sm" c="danger">
              Remove unavailable connections before saving.
            </Text>
          )}
          {e.save.error && (
            <Text role="alert" size="sm" c="danger">
              {e.save.error}
            </Text>
          )}
          <Text role="status" size="sm">
            {e.save.notice || e.announcement}
          </Text>
          <Group>
            <Button type="submit" loading={e.save.pending}>
              Save preset
            </Button>
          </Group>
        </Stack>
      </form>
    </Section>
  );
}
