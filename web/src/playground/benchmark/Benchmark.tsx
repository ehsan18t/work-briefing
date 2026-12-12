import { Checkbox, MultiSelect, Pill, Select, Switch, TextInput } from "@mantine/core";
import {
  IconBell,
  IconCheck,
  IconChevronDown,
  IconFileCheck,
  IconFolder,
  IconLock,
  IconPencil,
  IconUsers,
} from "@tabler/icons-react";
import { useRef } from "react";
import { projects } from "../reference/constants/projects";
import type { PreviewState } from "../types/PreviewState";
import styles from "./Benchmark.module.css";
import { teamIcons, teams } from "./constants/teams";
import { useBenchmark } from "./hooks/useBenchmark";
import { ProjectMark } from "./ProjectMark";

const menu = {
  root: styles.property,
  input: styles.control,
  wrapper: styles.wrapper,
  label: styles.label,
  section: styles.icon,
  dropdown: styles.dropdown,
  option: styles.option,
  empty: styles.empty,
};

export function Benchmark({ state }: { state: PreviewState }) {
  const form = useBenchmark(state);
  const teamInput = useRef<HTMLInputElement>(null);
  const loading = state === "loading";
  const readOnly = state === "readonly";
  const disabled = loading || state === "disabled";
  const field = { readOnly, disabled };
  const choice = { ...field, "aria-readonly": readOnly, labelPosition: "left" as const };
  const row = { body: styles.row, label: styles.choice, labelWrapper: styles.choiceText };
  const search = {
    ...field,
    searchable: true,
    selectFirstOptionOnChange: true,
    selectFirstOptionOnDropdownOpen: true,
    openOnFocus: false,
    rightSectionPointerEvents: "none" as const,
    leftSectionPointerEvents: "none" as const,
    rightSection: <IconChevronDown size={18} aria-hidden="true" />,
    comboboxProps: { transitionProps: { duration: 180, transition: "pop-top-left" as const } },
  };
  const success = state === "success" && !!form.values.title.trim();
  const TitleIcon = disabled || readOnly ? IconLock : success ? IconCheck : IconPencil;
  return (
    <section className={`${styles.editor} tw:mx-auto tw:grid tw:gap-6`} aria-label="Task details">
      <TextInput
        label="Task title"
        placeholder="What needs doing?"
        required
        withAsterisk={false}
        classNames={{ input: styles.title, wrapper: styles.wrapper, label: styles.eyebrow, section: styles.icon }}
        rightSectionPointerEvents="none"
        rightSection={<TitleIcon size={20} aria-hidden="true" />}
        success={success && "Title looks good."}
        {...field}
        {...form.getInputProps("title")}
      />
      <div className="tw:grid tw:gap-4">
        <Select
          label={
            <>
              <IconFolder size={20} aria-hidden="true" />
              Project
            </>
          }
          placeholder="Search projects"
          data={projects}
          leftSection={<ProjectMark project={form.values.project} />}
          renderOption={({ option, checked }) => (
            <>
              <ProjectMark project={option.value} />
              <span className="tw:flex-1">{option.label}</span>
              {checked && <IconCheck size={18} aria-hidden="true" />}
            </>
          )}
          nothingFoundMessage="No matching projects"
          classNames={menu}
          loading={loading}
          {...search}
          {...form.getInputProps("project")}
        />
        <MultiSelect
          label={
            <>
              <IconUsers size={20} aria-hidden="true" />
              Teams
            </>
          }
          data={teams}
          ref={teamInput}
          nothingFoundMessage="No matching teams"
          placeholder={form.values.teams.length ? "" : "Search teams"}
          classNames={{ ...menu, pillsList: styles.pills, inputField: styles.search }}
          renderOption={({ option, checked }) => {
            const Icon = teamIcons[option.label];
            return (
              <>
                {Icon && <Icon size={18} aria-hidden="true" />}
                <span className="tw:flex-1">{option.label}</span>
                {checked && <IconCheck size={18} aria-hidden="true" />}
              </>
            );
          }}
          renderPill={({ option: { label: value }, onRemove }) => {
            const Icon = teamIcons[value];
            return (
              <Pill
                data-team={value}
                classNames={{ root: styles.tag, remove: styles.remove, label: styles.tagLabel }}
                withRemoveButton={!readOnly && !disabled}
                removeButtonProps={{
                  "aria-label": `Remove ${value}`,
                  "aria-hidden": false,
                  tabIndex: 0,
                  iconSize: 12,
                  onClick: () => teamInput.current?.focus(),
                }}
                onRemove={() => onRemove?.()}
              >
                {Icon && <Icon size={16} aria-hidden="true" />}
                {value}
              </Pill>
            );
          }}
          {...search}
          {...form.getInputProps("teams")}
        />
      </div>
      <div className={`${styles.choices} tw:grid tw:gap-2`}>
        <Checkbox
          label={
            <>
              <IconFileCheck size={20} aria-hidden="true" />
              Ready for review
            </>
          }
          classNames={{ ...row, input: styles.mark, icon: styles.check }}
          {...choice}
          {...form.getInputProps("review", { type: "checkbox" })}
        />
        <Switch
          label={
            <>
              <IconBell size={20} aria-hidden="true" />
              Remind me tomorrow
            </>
          }
          withThumbIndicator={false}
          classNames={{ ...row, track: styles.track, thumb: styles.thumb }}
          {...choice}
          {...form.getInputProps("reminder", { type: "checkbox" })}
        />
      </div>
    </section>
  );
}
