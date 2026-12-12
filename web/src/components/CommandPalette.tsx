import { Combobox, Modal, Text } from "@mantine/core";
import { IconChecklist, IconNote, IconPlus, IconSearch } from "@tabler/icons-react";
import styles from "../app/CommandPalette.module.css";
import { useCommandPalette } from "../app/hooks/useCommandPalette";
import type { PaletteProps } from "../app/types/palette";
import { SearchInput } from "../design-system/primitives/SearchInput";

export function CommandPalette(props: PaletteProps) {
  const { workOnly, q, query, matches, pending, loading, error, update, store, choose } = useCommandPalette(props);
  return (
    <Modal
      opened={props.opened}
      onClose={props.onClose}
      title="Search or add"
      size="lg"
      classNames={{ content: styles.panel, header: styles.header, body: "tw:pt-2", title: "tw:font-semibold" }}
      yOffset="6dvh"
      xOffset="0.75rem"
    >
      <Combobox store={store} onOptionSubmit={choose}>
        <Combobox.Target>
          <SearchInput
            data-autofocus
            aria-label="Search"
            placeholder={workOnly ? "Search work tasks" : "Search tasks and personal lists"}
            value={q}
            onChange={update}
          />
        </Combobox.Target>
        <Combobox.Options className={styles.results} aria-label="Search results">
          {matches.tasks.length > 0 && (
            <Combobox.Group label="Open tasks">
              {matches.tasks.map((task) => (
                <Combobox.Option key={task.id} value={task.id} className={styles.option}>
                  <IconChecklist size={18} />
                  <span>{task.title}</span>
                  {task.scope === "personal" && <small>Personal</small>}
                  {task.checklist.total > 0 && (
                    <small>
                      {task.checklist.done}/{task.checklist.total}
                    </small>
                  )}
                  <small>{task.id}</small>
                </Combobox.Option>
              ))}
            </Combobox.Group>
          )}
          {matches.notes.length > 0 && (
            <Combobox.Group label="Personal lists and notes">
              {matches.notes.map((note) => (
                <Combobox.Option key={note.id} value={`note-${note.id}`} className={styles.option}>
                  <IconNote size={18} />
                  <span>{note.title}</span>
                  {note.checklist.total > 0 && (
                    <small>
                      {note.checklist.done}/{note.checklist.total}
                    </small>
                  )}
                  <small>{note.id}</small>
                </Combobox.Option>
              ))}
            </Combobox.Group>
          )}
          {!matches.tasks.length && !matches.notes.length && (
            <Text size="sm" c="dimmed" ta="center" py="md" role="status">
              {loading
                ? "Searching…"
                : error
                  ? "Search is unavailable."
                  : query
                    ? "No matches found."
                    : "No open tasks yet."}
            </Text>
          )}
          {query && (
            <Combobox.Group label="Actions">
              <Combobox.Option value="work" disabled={pending} className={styles.option}>
                <IconPlus size={18} />
                Add work task
              </Combobox.Option>
              {!workOnly && (
                <>
                  <Combobox.Option value="personal" disabled={pending} className={styles.option}>
                    <IconPlus size={18} />
                    Add personal task
                  </Combobox.Option>
                  <Combobox.Option value="list" disabled={pending} className={styles.option}>
                    <IconPlus size={18} />
                    New personal list
                  </Combobox.Option>
                  <Combobox.Option value="context" className={styles.option}>
                    <IconSearch size={18} />
                    Search memory and meetings
                  </Combobox.Option>
                </>
              )}
            </Combobox.Group>
          )}
        </Combobox.Options>
      </Combobox>
    </Modal>
  );
}
