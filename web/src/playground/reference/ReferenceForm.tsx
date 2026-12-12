import { ActionIcon, Button, Checkbox, Group, PasswordInput, Radio, Select, Switch, TextInput } from "@mantine/core";
import { IconBell, IconCheck, IconChevronDown, IconLock, IconPencil, IconX } from "@tabler/icons-react";
import { searchableSelect } from "../../design-system/primitives/searchableSelect";
import { ProjectMark } from "../benchmark/ProjectMark";
import type { PreviewState } from "../types/PreviewState";
import { projects } from "./constants/projects";
import { useReferenceForm } from "./hooks/useReferenceForm";
import styles from "./ReferenceForm.module.css";

export function ReferenceForm({ state }: { state: PreviewState }) {
  const { form, pending, saved, status, statusRef, disabled, readOnly, clearTitle, submit } = useReferenceForm(state);
  const { title, project, done, day } = form.values;
  const field = { disabled, readOnly };
  return (
    <form className={styles.form} onSubmit={submit} aria-label="Sample task" noValidate autoComplete="off">
      <div className={styles.preview}>
        <Checkbox
          label={<span className={done ? styles.done : styles.title}>{title.trim() || "Untitled task"}</span>}
          aria-readonly={readOnly}
          {...field}
          {...form.getInputProps("done", { type: "checkbox" })}
        />
        <span>{project || "No project"}</span>
        <span className={styles.time}>{day}, 3:30 PM</span>
      </div>
      <div className={`${styles.fields} tw:grid tw:gap-6`}>
        <TextInput
          required
          label="Task title"
          placeholder="What needs doing?"
          leftSection={<IconPencil size={18} aria-hidden="true" />}
          leftSectionPointerEvents="none"
          rightSectionPointerEvents="all"
          rightSection={
            title && !readOnly ? (
              <ActionIcon
                type="button"
                variant="subtle"
                aria-label="Clear task title"
                onClick={clearTitle}
                disabled={disabled}
              >
                <IconX size={18} aria-hidden="true" />
              </ActionIcon>
            ) : null
          }
          {...field}
          {...form.getInputProps("title")}
        />
        <Select
          required
          {...searchableSelect}
          label="Project"
          placeholder="Search projects"
          data={projects}
          leftSection={<ProjectMark project={project} />}
          leftSectionPointerEvents="none"
          rightSection={<IconChevronDown size={18} aria-hidden="true" />}
          rightSectionPointerEvents="none"
          nothingFoundMessage="No matching projects"
          {...field}
          {...form.getInputProps("project")}
        />
        <div>
          <Radio.Group label="Schedule" disabled={disabled || readOnly} {...form.getInputProps("day")}>
            <Group gap="lg">
              <Radio value="Today" label="Today" />
              <Radio value="Tomorrow" label="Tomorrow" />
            </Group>
          </Radio.Group>
          <Switch
            label={
              <>
                <IconBell size={18} aria-hidden="true" />
                Remind me 10 minutes before
              </>
            }
            labelPosition="left"
            aria-readonly={readOnly}
            {...field}
            {...form.getInputProps("reminder", { type: "checkbox" })}
          />
        </div>
        <PasswordInput
          label="Preview code (optional)"
          description="Use a made-up code only."
          autoComplete="new-password"
          visibilityToggleButtonProps={{ "aria-label": "Show preview code" }}
          leftSection={<IconLock size={18} aria-hidden="true" />}
          leftSectionPointerEvents="none"
          {...field}
          {...form.getInputProps("code")}
        />
      </div>
      <div className={styles.footer}>
        <span ref={statusRef} tabIndex={-1} role="status" className={saved ? styles.saved : undefined}>
          {status}
        </span>
        <Button
          leftSection={<IconCheck size={18} aria-hidden="true" />}
          type="submit"
          disabled={disabled || readOnly}
          loading={pending}
        >
          Save task
        </Button>
      </div>
    </form>
  );
}
