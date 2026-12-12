import { ActionIcon, Button, Checkbox, Group, PasswordInput, Radio, Select, Switch, TextInput } from "@mantine/core";
import { IconX } from "@tabler/icons-react";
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
      <div className={styles.fields}>
        <TextInput
          required
          label="Task title"
          placeholder="What needs doing?"
          rightSectionWidth="var(--wb-target)"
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
          searchable
          label="Project"
          placeholder="Search projects"
          data={projects}
          openOnFocus={false}
          selectFirstOptionOnChange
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
            label="Remind me 10 minutes before"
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
          rightSectionWidth="var(--wb-target)"
          {...field}
          {...form.getInputProps("code")}
        />
      </div>
      <div className={styles.footer}>
        <span ref={statusRef} tabIndex={-1} role="status" className={saved ? styles.saved : undefined}>
          {status}
        </span>
        <Button type="submit" disabled={disabled || readOnly} loading={pending}>
          Save task
        </Button>
      </div>
    </form>
  );
}
