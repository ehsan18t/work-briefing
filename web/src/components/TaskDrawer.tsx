import { Loader, Text } from "@mantine/core";
import { LoadError } from "../design-system/composites/layout/LoadError";
import { useTaskDrawer } from "../features/task-editor/hooks/useTaskDrawer";
import { TaskDetails } from "../features/task-editor/TaskDetails";
import { TaskEditor } from "../features/task-editor/TaskEditor";
import styles from "../features/task-editor/TaskEditor.module.css";
import { TaskPanel } from "../features/task-editor/TaskPanel";

export function TaskDrawer({ id, onClose }: { id: string; onClose: () => void }) {
  const { detail, timezone, workOnly, editing, editButton, edit, finishEdit, pending, error, retry } =
    useTaskDrawer(id);
  if (detail && editing) return <TaskEditor task={detail.task} timezone={timezone} onDone={finishEdit} />;
  return (
    <TaskPanel id={detail?.task.id} onClose={onClose}>
      {detail ? (
        <TaskDetails detail={detail} timezone={timezone} editButton={editButton} onEdit={edit} onClose={onClose} />
      ) : (
        <div className={styles.body}>
          {pending ? (
            <Loader size="sm" role="status" aria-label="Loading task details" />
          ) : error ? (
            <LoadError
              title="Task unavailable"
              message={workOnly ? "Could not load this work task." : error.message}
              onRetry={retry}
            />
          ) : (
            <Text role="status">
              {workOnly ? "Only work tasks can be opened in work-only mode." : "Task unavailable."}
            </Text>
          )}
        </div>
      )}
    </TaskPanel>
  );
}
