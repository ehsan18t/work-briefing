import { CloseButton, Drawer } from "@mantine/core";
import { usePanelLayout } from "./hooks/usePanelLayout";
import styles from "./TaskEditor.module.css";
import type { TaskPanelProps } from "./types/TaskPanelProps";

export function TaskPanel({ id, editing = false, onClose, children }: TaskPanelProps) {
  const { inline, heading } = usePanelLayout(onClose, editing);
  const title = (
    <>
      {editing ? "Edit task" : "Task details"}
      {id && <span className="tw:text-caption tw:text-muted tw:font-normal tw:tabular-nums">{id}</span>}
    </>
  );
  if (inline)
    return (
      <aside data-task-panel className={`${styles.panel} ${styles.inspector}`} aria-labelledby="task-title">
        <header className={`${styles.header} tw:flex tw:justify-between tw:items-center`}>
          <h2
            ref={heading}
            id="task-title"
            tabIndex={-1}
            className="tw:m-0 tw:flex tw:items-center tw:gap-3 tw:text-field tw:font-semibold"
          >
            {title}
          </h2>
          {!editing && <CloseButton aria-label="Close task details" onClick={onClose} />}
        </header>
        {children}
      </aside>
    );
  return (
    <Drawer.Root
      opened
      onClose={onClose}
      position="right"
      size="min(100%, 34rem)"
      closeOnEscape={!editing}
      closeOnClickOutside={!editing}
      classNames={{ content: styles.panel, header: styles.header }}
    >
      <Drawer.Overlay backgroundOpacity={0.32} />
      <Drawer.Content>
        <Drawer.Header>
          <Drawer.Title className="tw:flex tw:items-center tw:gap-3 tw:font-semibold">{title}</Drawer.Title>
          {!editing && <Drawer.CloseButton aria-label="Close task details" />}
        </Drawer.Header>
        {children}
      </Drawer.Content>
    </Drawer.Root>
  );
}
