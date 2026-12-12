import { ActionIcon, Button, Checkbox, Group, PasswordInput, Radio, Select, Switch, TextInput } from "@mantine/core";
import { IconBell, IconCheck, IconChevronDown, IconLock, IconPencil, IconX } from "@tabler/icons-react";
import { searchableSelect } from "../../design-system/primitives/searchableSelect";
import { ProjectMark } from "../benchmark/ProjectMark";
import type { PreviewState } from "../types/PreviewState";
import { projects } from "./constants/projects";
import { useReferenceForm } from "./hooks/useReferenceForm";
import styles from "./ReferenceForm.module.css";

const summary = "tw:grid tw:items-center tw:text-muted tw:text-body tw:border-rule";

export function ReferenceForm({ state }: { state: PreviewState }) {
  const { form, pending, saved, status, statusRef, disabled, readOnly, clearTitle, submit } = useReferenceForm(state);
  const { title, project, done, day } = form.values;
  const field = { disabled, readOnly };
  return (
    <form
      className="tw:@container tw:mx-auto tw:max-w-form tw:wrap-anywhere tw:text-ink"
      onSubmit={submit}
      aria-label="Sample task"
      noValidate
      autoComplete="off"
    >
      <div className={`${styles.preview} ${summary} tw:gap-x-3 tw:@xl:gap-6 tw:border-b tw:pb-3 tw:*:min-w-0`}>
        <Checkbox
          className="tw:col-span-full tw:@xl:col-auto"
          label={
            <span
              className={`tw:text-field tw:font-semibold ${done ? "tw:text-muted tw:line-through" : "tw:text-ink"}`}
            >
              {title.trim() || "Untitled task"}
            </span>
          }
          aria-readonly={readOnly}
          {...field}
          {...form.getInputProps("done", { type: "checkbox" })}
        />
        <span>{project || "No project"}</span>
        <span className="tw:tabular-nums">{day}, 3:30 PM</span>
      </div>
      <div className="tw:grid tw:grid-cols-1 tw:@xl:grid-cols-2 tw:gap-6 tw:py-6 tw:*:min-w-0">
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
      <div className={`${styles.footer} ${summary} tw:gap-3 tw:border-t tw:pt-4`}>
        <span ref={statusRef} tabIndex={-1} role="status" className={saved ? "tw:text-success" : undefined}>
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
