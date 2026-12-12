import { ActionIcon, Menu } from "@mantine/core";
import { DatePicker } from "@mantine/dates";
import {
  IconArrowLeft,
  IconCalendarEvent,
  IconCheck,
  IconChevronRight,
  IconDots,
  IconExternalLink,
  IconFlag,
  IconLayoutSidebarRight,
  IconRotateClockwise,
  IconTrash,
} from "@tabler/icons-react";
import { useTaskMenu } from "./hooks/useTaskMenu";
import styles from "./TaskRow.module.css";
import type { TaskMenuProps } from "./types/taskRow";

export function TaskMenu(props: TaskMenuProps) {
  const { task, row, details } = props;
  const menu = useTaskMenu(props);
  return (
    <Menu
      position="bottom-end"
      width={menu.view === "calendar" ? 284 : 232}
      opened={menu.view !== null}
      onChange={menu.change}
      withInitialFocusPlaceholder={false}
    >
      <Menu.Target>
        <ActionIcon variant="subtle" className={styles.action} aria-label={`Actions for ${task.id}`}>
          <IconDots size={18} />
        </ActionIcon>
      </Menu.Target>
      <Menu.Dropdown className={styles.menu}>
        {!menu.view || menu.view === "actions" ? (
          <>
            <Menu.Label className="tw:wrap-anywhere">{details}</Menu.Label>
            <Menu.Item ref={menu.first} leftSection={<IconLayoutSidebarRight size={18} />} onClick={row.openDetails}>
              Open details
            </Menu.Item>
            {task.link && (
              <Menu.Item
                component="a"
                href={task.link}
                rel="noreferrer"
                target="_blank"
                leftSection={<IconExternalLink size={18} />}
              >
                Open source
              </Menu.Item>
            )}
            {!row.closed && (
              <>
                <Menu.Item
                  leftSection={<IconCalendarEvent size={18} />}
                  rightSection={<IconChevronRight size={16} />}
                  closeMenuOnClick={false}
                  onClick={menu.showSchedule}
                  disabled={row.pending}
                >
                  Schedule
                </Menu.Item>
                <Menu.Item
                  leftSection={<IconFlag size={18} />}
                  rightSection={<IconChevronRight size={16} />}
                  closeMenuOnClick={false}
                  onClick={menu.showPriority}
                  disabled={row.pending}
                >
                  Set priority
                </Menu.Item>
              </>
            )}
            <Menu.Divider />
            <Menu.Item
              leftSection={row.closed ? <IconRotateClockwise size={18} /> : <IconCheck size={18} />}
              onClick={row.toggle}
              disabled={row.pending}
            >
              {row.closed ? "Reopen" : "Complete"}
            </Menu.Item>
            {!row.closed && (
              <Menu.Item color="danger" leftSection={<IconTrash size={18} />} onClick={row.drop} disabled={row.pending}>
                Drop
              </Menu.Item>
            )}
          </>
        ) : (
          <>
            <Menu.Item
              ref={menu.first}
              leftSection={<IconArrowLeft size={18} />}
              closeMenuOnClick={false}
              onClick={menu.back}
            >
              {menu.view === "calendar" ? "Back to schedule" : "Back to actions"}
            </Menu.Item>
            <Menu.Divider />
            {menu.view === "priority" && (
              <>
                <Menu.Label>Task priority</Menu.Label>
                {menu.priorities.map((priority) => (
                  <Menu.Item
                    key={priority.value}
                    rightSection={priority.selected && <IconCheck size={18} />}
                    onClick={priority.select}
                  >
                    {priority.label}
                  </Menu.Item>
                ))}
                {task.priority && <Menu.Item onClick={menu.reset}>Reset to Auto</Menu.Item>}
              </>
            )}
            {menu.view === "schedule" && (
              <>
                <Menu.Label>Schedule for</Menu.Label>
                {menu.dates.map((date) => (
                  <Menu.Item key={date.label} onClick={date.select}>
                    {date.label}
                  </Menu.Item>
                ))}
                <Menu.Item
                  rightSection={<IconChevronRight size={16} />}
                  closeMenuOnClick={false}
                  onClick={menu.showCalendar}
                >
                  Choose date
                </Menu.Item>
                {task.planned_date && (
                  <Menu.Item color="danger" onClick={menu.clear}>
                    Clear plan
                  </Menu.Item>
                )}
              </>
            )}
            {menu.view === "calendar" && (
              <DatePicker className="tw:mx-auto" size="sm" value={task.planned_date} onChange={menu.chooseDate} />
            )}
          </>
        )}
      </Menu.Dropdown>
    </Menu>
  );
}
