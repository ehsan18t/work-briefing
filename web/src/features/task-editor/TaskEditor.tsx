import { Alert, Button, Group, Text } from "@mantine/core";
import type { TaskView } from "../../../../shared/types";
import { day } from "../../format";
import { useTaskEditor } from "./hooks/useTaskEditor";
import styles from "./TaskEditor.module.css";
import { TaskFields } from "./TaskFields";
import { TaskPanel } from "./TaskPanel";

export function TaskEditor({
  task,
  timezone,
  onDone,
}: {
  task: TaskView;
  timezone: string | undefined;
  onDone: () => void;
}) {
  const { panel, form, pending, conflict, submit, overwrite, reload } = useTaskEditor(task, timezone, onDone);
  return (
    <TaskPanel id={task.id} editing onClose={onDone}>
      <form
        id="task-edit-form"
        tabIndex={-1}
        aria-label="Edit task"
        ref={panel}
        className={styles.body}
        onSubmit={submit}
      >
        {conflict && (
          <Alert mb="md" color="warning" title="This task changed elsewhere">
            <Text size="sm">
              <b>{conflict.title}</b>
              {conflict.planned_date ? ` · planned ${day(conflict.planned_date, timezone)}` : ""}
              {conflict.due_date ? ` · due ${day(conflict.due_date, timezone)}` : ""} · {conflict.status}
            </Text>
            <Text size="sm" mt="xs">
              Saving replaces the latest values only in fields you changed. Other changes are kept.
            </Text>
            <Group mt="sm" gap="xs">
              <Button loading={pending} disabled={!form.values.title.trim()} onClick={overwrite}>
                Save my edits
              </Button>
              <Button variant="default" disabled={pending} onClick={reload}>
                Discard my edits
              </Button>
            </Group>
          </Alert>
        )}
        <TaskFields task={task} form={form} pending={pending} />
      </form>
      <footer className={styles.actions}>
        <Button variant="default" disabled={pending} onClick={onDone}>
          Cancel
        </Button>
        <Button
          type="submit"
          form="task-edit-form"
          loading={pending}
          disabled={!!conflict || !form.isDirty() || !form.values.title.trim()}
        >
          Save changes
        </Button>
      </footer>
    </TaskPanel>
  );
}
