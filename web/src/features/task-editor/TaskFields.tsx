import { Group, Radio, Select, Text, Textarea, TextInput } from "@mantine/core";
import { DatePickerInput } from "@mantine/dates";
import type { UseFormReturnType } from "@mantine/form";
import { IconCalendarDue, IconCalendarEvent, IconFlag, IconFolder, IconRepeat } from "@tabler/icons-react";
import { PRIORITY_LEVELS, REPEAT_RULES, type TaskView } from "../../../../shared/types";
import { useScopeMode } from "../../app/hooks/presentation";
import { PRIORITY_META, REPEAT_LABEL } from "../../format";
import { useDateField } from "./hooks/useDateField";
import styles from "./TaskEditor.module.css";
import type { TaskDraft } from "./types/TaskDraft";

const priorities = [
  { value: "", label: "Auto" },
  ...PRIORITY_LEVELS.map((value) => ({ value, label: PRIORITY_META[value]?.label ?? value })),
];
const repeats = [
  { value: "", label: "Never" },
  ...REPEAT_RULES.map((value) => ({ value, label: REPEAT_LABEL[value] ?? value })),
];

export function TaskFields({
  form,
  task,
  pending,
}: {
  form: UseFormReturnType<TaskDraft>;
  task?: TaskView;
  pending: boolean;
}) {
  const workOnly = useScopeMode() === "work";
  const planned = useDateField("Planned for");
  const deadline = useDateField("Deadline");
  return (
    <div className="tw:@container tw:grid tw:gap-4 tw:*:min-w-0">
      {task ? (
        <Textarea
          label="Title"
          autosize
          minRows={1}
          maxRows={6}
          required
          maxLength={300}
          classNames={{ input: styles.title }}
          disabled={pending}
          {...form.getInputProps("title")}
        />
      ) : (
        <TextInput
          label="Title"
          data-autofocus
          required
          placeholder="What needs doing?"
          maxLength={300}
          classNames={{ input: styles.title }}
          disabled={pending}
          {...form.getInputProps("title")}
        />
      )}
      {task?.source_id && (
        <Text size="xs" c="dimmed">
          {task.personal_title && "Your title · "}Source {task.source_id}
        </Text>
      )}
      {!workOnly && (
        <Radio.Group label="Scope" {...form.getInputProps("scope")}>
          <Group gap="lg">
            <Radio disabled={pending} value="work" label="Work" />
            <Radio disabled={pending} value="personal" label="Personal" />
          </Group>
        </Radio.Group>
      )}
      <div className="tw:grid tw:@[21rem]:grid-cols-2 tw:gap-4 tw:*:min-w-0">
        <DatePickerInput
          {...planned}
          label={
            <>
              <IconCalendarEvent size={18} aria-hidden="true" />
              Planned for
            </>
          }
          placeholder="Choose date"
          disabled={pending}
          {...form.getInputProps("planned_date")}
        />
        <DatePickerInput
          {...deadline}
          label={
            <>
              <IconCalendarDue size={18} aria-hidden="true" />
              Deadline
            </>
          }
          placeholder={task?.kind === "rsvp" ? "Set by Calendar" : "Choose date"}
          disabled={pending || task?.kind === "rsvp"}
          {...form.getInputProps("due_date")}
        />
        <Select
          label={
            <>
              <IconFlag size={18} aria-hidden="true" />
              Priority
            </>
          }
          description={task?.source_priority ? `Jira · ${task.source_priority}` : undefined}
          data={priorities}
          allowDeselect={false}
          disabled={pending}
          {...form.getInputProps("priority")}
        />
        <Select
          label={
            <>
              <IconRepeat size={18} aria-hidden="true" />
              Repeat
            </>
          }
          data={repeats}
          allowDeselect={false}
          disabled={pending}
          {...form.getInputProps("repeat_rule")}
        />
      </div>
      <TextInput
        label={
          <>
            <IconFolder size={18} aria-hidden="true" />
            Project
          </>
        }
        placeholder="Optional"
        maxLength={80}
        disabled={pending}
        {...form.getInputProps("project")}
      />
      <Textarea
        label="Notes or checklist"
        placeholder={"Add details or start a checklist\n- [ ] First step"}
        autosize
        minRows={3}
        maxRows={10}
        maxLength={4000}
        disabled={pending}
        {...form.getInputProps("notes")}
      />
    </div>
  );
}
