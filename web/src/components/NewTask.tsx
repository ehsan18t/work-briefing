import { ActionIcon, Button, Modal, useMatches } from "@mantine/core";
import { IconPlus } from "@tabler/icons-react";
import { useNewTask } from "../features/task-editor/hooks/useNewTask";
import styles from "../features/task-editor/TaskEditor.module.css";
import { TaskFields } from "../features/task-editor/TaskFields";

export function NewTask() {
  const { opened, start, close, form, submit, pending, fullScreen } = useNewTask();
  const compact = useMatches({ base: true, md: false });
  return (
    <>
      {compact ? (
        <ActionIcon variant="filled" aria-label="New task" onClick={start}>
          <IconPlus size={20} aria-hidden />
        </ActionIcon>
      ) : (
        <Button fullWidth leftSection={<IconPlus aria-hidden />} onClick={start}>
          New task
        </Button>
      )}
      <Modal.Root
        opened={opened}
        onClose={close}
        centered
        fullScreen={fullScreen}
        size="34rem"
        xOffset={0}
        yOffset="1rem"
        closeOnClickOutside={!pending}
        closeOnEscape={!pending}
        classNames={{ content: styles.panel, header: styles.header }}
      >
        <Modal.Overlay />
        <Modal.Content>
          <Modal.Header>
            <Modal.Title className="tw:font-semibold">New task</Modal.Title>
            <Modal.CloseButton disabled={pending} aria-label="Close new task" />
          </Modal.Header>
          <form id="new-task" onSubmit={submit} className={styles.body}>
            <TaskFields form={form} pending={pending} />
          </form>
          <footer className={styles.actions}>
            <Button variant="default" disabled={pending} onClick={close}>
              Cancel
            </Button>
            <Button type="submit" form="new-task" loading={pending} disabled={!form.values.title.trim()}>
              Add task
            </Button>
          </footer>
        </Modal.Content>
      </Modal.Root>
    </>
  );
}
