import {
  Autocomplete,
  type ComboboxRenderPillInput,
  MultiSelect,
  NumberInput,
  Pill,
  Select,
  TagsInput,
  Text,
  Textarea,
  Title,
} from "@mantine/core";
import { DatePickerInput, TimeInput } from "@mantine/dates";
import {
  IconArmchair,
  IconCalendarEvent,
  IconCalendarWeek,
  IconChevronDown,
  IconClock,
  IconDeviceProjector,
  IconMapPin,
  IconPresentation,
  type TablerIcon,
} from "@tabler/icons-react";
import { type RefObject, useRef } from "react";
import { searchableSelect } from "../../design-system/primitives/searchableSelect";
import teamStyles from "../benchmark/Benchmark.module.css";
import { teamIcons } from "../benchmark/constants/teams";
import type { PreviewState } from "../types/PreviewState";
import { calendarLabels, equipment, formats, teams, topics } from "./constants/workshop";
import styles from "./Fields.module.css";
import { useSchedule } from "./hooks/useSchedule";
import { useVenue } from "./hooks/useVenue";

const fieldGrid = "tw:mt-4 tw:grid tw:grid-cols-1 tw:@xl:grid-cols-2 tw:items-start tw:gap-4 tw:*:min-w-0";
const calendarIcon = `${styles.calendarIcon} tw:box-content tw:rounded-control tw:bg-tint tw:p-1 tw:text-accent`;
const calendarTarget = "tw:min-w-target tw:min-h-target tw:tabular-nums";
const navigation = `${styles.target} ${calendarTarget}`;
const chevron = <IconChevronDown size={18} aria-hidden="true" />;
const modal = {
  withCloseButton: true,
  closeButtonProps: { "aria-label": "Close calendar", iconSize: 22 },
  xOffset: 0,
  classNames: { body: `${styles.calendarBody} tw:bg-surface`, header: "tw:bg-surface" },
};
const calendar = {
  ariaLabels: calendarLabels,
  valueFormat: "D MMM YYYY",
  withCellSpacing: false,
  clearable: true,
  dropdownType: "modal" as const,
  leftSectionPointerEvents: "none" as const,
  classNames: {
    day: `${styles.day} ${calendarTarget} tw:text-ink tw:text-body`,
    calendarHeader: "tw:max-w-none",
    calendarHeaderControl: navigation,
    calendarHeaderLevel: navigation,
    monthsListControl: navigation,
    yearsListControl: navigation,
    input: "tw:tabular-nums tw:wrap-anywhere",
  },
};

export function Fields({ state }: { state: PreviewState }) {
  const venue = useVenue(state);
  const schedule = useSchedule(state);
  const teamSearch = useRef<HTMLInputElement>(null);
  const topicSearch = useRef<HTMLInputElement>(null);
  const empty = state === "empty";
  const field = {
    disabled: state === "disabled",
    readOnly: state === "readonly",
    leftSectionPointerEvents: "none" as const,
  };
  const locked = field.disabled || field.readOnly;

  function pill(
    { option, onRemove }: ComboboxRenderPillInput,
    input: RefObject<HTMLInputElement | null>,
    Icon?: TablerIcon,
  ) {
    return (
      <Pill
        className={teamStyles.tag}
        data-team={Icon ? option.label : undefined}
        withRemoveButton={!locked}
        removeButtonProps={{
          "aria-label": `Remove ${option.label}`,
          "aria-hidden": false,
          tabIndex: 0,
          iconSize: 12,
          onClick: () => input.current?.focus(),
        }}
        onRemove={() => onRemove?.()}
      >
        {Icon && <Icon size={16} aria-hidden="true" />}
        <span className="tw:truncate" title={option.label}>
          {option.label}
        </span>
      </Pill>
    );
  }

  return (
    <section className="tw:@container tw:mx-auto tw:max-w-2xl" aria-label="Workshop setup">
      <Text size="xs" className="tw:text-accent tw:font-bold tw:uppercase tw:tracking-widest">
        Event details
      </Text>
      <Title order={3} size="h1" className="tw:mt-2">
        Workshop setup
      </Title>
      <div className={`${fieldGrid} tw:mb-8`}>
        <Select
          label="Format"
          rightSection={chevron}
          leftSection={<IconPresentation size={20} aria-hidden="true" />}
          placeholder="Choose a format"
          data={formats}
          defaultValue={empty ? null : "Hybrid"}
          {...field}
        />
        <div>
          <Select
            label="Venue"
            rightSection={chevron}
            leftSection={<IconMapPin size={20} aria-hidden="true" />}
            placeholder="Search venues"
            searchable
            openOnFocus={false}
            clearable
            clearSectionMode={venue.value && !locked ? "clear" : "rightSection"}
            clearButtonProps={{
              "aria-label": "Clear venue",
              className: styles.clear,
              "aria-hidden": false,
              tabIndex: 0,
            }}
            {...field}
            {...venue}
          />
          <Text size="xs" className="tw:mt-2 tw:text-muted" role="status">
            {venue.loading
              ? "Looking up venues…"
              : venue.value
                ? `Selected venue: ${venue.value}`
                : "Type to search sample venues."}
          </Text>
        </div>
        <MultiSelect
          label="Invited teams"
          rightSection={chevron}
          ref={teamSearch}
          placeholder={locked ? "" : "Find teams"}
          data={teams}
          nothingFoundMessage="No matching teams"
          defaultValue={empty ? [] : ["Research"]}
          renderPill={(props) => pill(props, teamSearch, teamIcons[props.option.label])}
          {...searchableSelect}
          {...field}
        />
        <Autocomplete
          label="Equipment"
          leftSection={<IconDeviceProjector size={20} aria-hidden="true" />}
          placeholder="Type or pick an item"
          data={equipment}
          defaultValue={empty ? "" : "Projector"}
          {...field}
        />
        <TagsInput
          label="Topics"
          ref={topicSearch}
          openOnFocus={false}
          placeholder={locked ? "" : "Add topic"}
          description="Press Enter or type a comma to add a topic."
          inputWrapperOrder={["label", "input", "description", "error"]}
          data={topics}
          className="tw:col-span-full"
          renderPill={(props) => pill(props, topicSearch)}
          defaultValue={empty ? [] : ["Planning", "Design"]}
          {...field}
        />
      </div>
      <Title order={3} size="h2">
        Capacity and cost
      </Title>
      <div className={`${fieldGrid} tw:mb-8`}>
        <NumberInput
          label="Seats"
          leftSection={<IconArmchair size={20} aria-hidden="true" />}
          placeholder="0"
          defaultValue={empty ? "" : 12}
          allowDecimal={false}
          allowNegative={false}
          inputMode="numeric"
          hideControls
          {...field}
        />
        <NumberInput
          label="Budget (BDT)"
          placeholder="৳ 0.00"
          defaultValue={empty ? "" : 18500}
          prefix="৳ "
          thousandSeparator=","
          thousandsGroupStyle="lakh"
          decimalScale={2}
          fixedDecimalScale
          allowNegative={false}
          inputMode="decimal"
          hideControls
          {...field}
        />
        <Textarea
          className="tw:col-span-full"
          label="Setup notes"
          placeholder="Describe the room layout"
          autosize
          minRows={2}
          maxRows={5}
          defaultValue={empty ? "" : "Set up two tables near the entrance.\nLeave the center aisle clear."}
          {...field}
        />
      </div>
      <Title order={3} size="h2" className="tw:border-t tw:border-rule tw:pt-6">
        Schedule
      </Title>
      <div className={fieldGrid}>
        <DatePickerInput
          label="Workshop date"
          placeholder="Choose a day"
          leftSection={<IconCalendarEvent size={20} className={calendarIcon} aria-hidden="true" />}
          modalProps={{ ...modal, title: "Workshop date" }}
          disabled={locked}
          {...calendar}
          {...schedule.workshop}
        />
        <TimeInput
          label="Start time"
          leftSection={<IconClock size={20} aria-hidden="true" />}
          defaultValue={empty ? "" : "15:30"}
          {...field}
        />
        <DatePickerInput
          type="range"
          className="tw:col-span-full"
          label="Registration window"
          placeholder="Choose start and end dates"
          labelSeparator="→"
          leftSection={<IconCalendarWeek size={20} className={calendarIcon} aria-hidden="true" />}
          modalProps={{ ...modal, title: "Registration window" }}
          disabled={locked}
          {...calendar}
          {...schedule.registration}
        />
      </div>
    </section>
  );
}
