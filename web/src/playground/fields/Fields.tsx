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

const chevron = <IconChevronDown size={18} aria-hidden="true" />;
const modal = {
  withCloseButton: true,
  closeButtonProps: { "aria-label": "Close calendar", iconSize: 22 },
  xOffset: 0,
  classNames: { body: styles.calendarBody, header: styles.calendarHeader },
};
const calendar = {
  ariaLabels: calendarLabels,
  valueFormat: "D MMM YYYY",
  withCellSpacing: false,
  clearable: true,
  dropdownType: "modal" as const,
  leftSectionPointerEvents: "none" as const,
  classNames: {
    day: styles.day,
    calendarHeader: styles.nav,
    calendarHeaderControl: styles.target,
    calendarHeaderLevel: styles.target,
    monthsListControl: styles.target,
    yearsListControl: styles.target,
    input: styles.date,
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
    <section className={`${styles.workshop} tw:mx-auto`} aria-label="Workshop setup">
      <Text size="xs" fw={700} c="var(--wb-accent)" tt="uppercase" className="tw:tracking-widest">
        Event details
      </Text>
      <Title order={3} size="h1" mt="xs">
        Workshop setup
      </Title>
      <div className={styles.grid}>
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
          <Text size="xs" c="dimmed" role="status" mt="xs">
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
          className={styles.full}
          renderPill={(props) => pill(props, topicSearch)}
          defaultValue={empty ? [] : ["Planning", "Design"]}
          {...field}
        />
      </div>
      <Title order={3} size="h2">
        Capacity and cost
      </Title>
      <div className={styles.grid}>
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
          className={styles.full}
          label="Setup notes"
          placeholder="Describe the room layout"
          autosize
          minRows={2}
          maxRows={5}
          defaultValue={empty ? "" : "Set up two tables near the entrance.\nLeave the center aisle clear."}
          {...field}
        />
      </div>
      <Title order={3} size="h2" className={styles.schedule}>
        Schedule
      </Title>
      <div className={styles.grid}>
        <DatePickerInput
          label="Workshop date"
          placeholder="Choose a day"
          leftSection={<IconCalendarEvent size={20} className={styles.calendarIcon} aria-hidden="true" />}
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
          className={styles.full}
          label="Registration window"
          placeholder="Choose start and end dates"
          labelSeparator="→"
          leftSection={<IconCalendarWeek size={20} className={styles.calendarIcon} aria-hidden="true" />}
          modalProps={{ ...modal, title: "Registration window" }}
          disabled={locked}
          {...calendar}
          {...schedule.registration}
        />
      </div>
    </section>
  );
}
