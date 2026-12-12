import { Autocomplete, MultiSelect, NumberInput, Select, TagsInput, Textarea, Title } from "@mantine/core";
import { DatePickerInput, TimeInput } from "@mantine/dates";
import type { PreviewState } from "../types/PreviewState";
import { calendarLabels, equipment, formats, teams, topics } from "./constants/workshop";
import styles from "./Fields.module.css";
import { useCalendarClear } from "./hooks/useCalendarClear";
import { useVenue } from "./hooks/useVenue";

export function Fields({ state }: { state: PreviewState }) {
  const venue = useVenue(state);
  const clearDay = useCalendarClear("Clear workshop date");
  const clearRange = useCalendarClear("Clear registration dates");
  const empty = state === "empty";
  const field = { disabled: state === "disabled", readOnly: state === "readonly" };
  const pills = { pill: styles.pill, inputField: styles.input };
  const calendar = {
    disabled: field.disabled || field.readOnly,
    ariaLabels: calendarLabels,
    valueFormat: "D MMM YYYY",
    withCellSpacing: false,
    rightSectionWidth: "var(--wb-target)",
    classNames: { day: styles.day, calendarHeaderControl: styles.nav },
  };
  const modal = {
    withCloseButton: true,
    closeButtonProps: { "aria-label": "Close calendar" },
    padding: "xs",
    xOffset: "var(--mantine-spacing-xs)",
  };
  return (
    <div className={styles.panel}>
      <Title order={3}>Workshop setup</Title>
      <div className={styles.grid}>
        <Select
          label="Format"
          placeholder="Choose a format"
          data={formats}
          defaultValue={empty ? null : "Hybrid"}
          {...field}
        />
        <Select
          label="Venue"
          description="Type to search sample venues."
          placeholder="Search venues"
          searchable
          clearable
          clearSectionMode="clear"
          rightSectionWidth="var(--wb-target)"
          clearButtonProps={{ "aria-label": "Clear venue", "aria-hidden": false, tabIndex: 0 }}
          {...field}
          {...venue}
        />
        <p className={styles.summary} role="status">
          {venue.loading ? "Looking up venues…" : `Selected venue: ${venue.value ?? "None"}`}
        </p>
        <MultiSelect
          label="Invited teams"
          searchable
          placeholder="Find teams"
          data={teams}
          nothingFoundMessage="No matching teams"
          classNames={pills}
          defaultValue={empty ? [] : ["Research"]}
          {...field}
        />
        <Autocomplete
          label="Equipment"
          placeholder="Type or pick an item"
          data={equipment}
          defaultValue={empty ? "" : "Projector"}
          {...field}
        />
        <TagsInput
          label="Topics"
          placeholder="Add topic"
          description="Press Enter or type a comma to add a topic."
          data={topics}
          className={styles.full}
          classNames={pills}
          defaultValue={empty ? [] : ["Planning", "Design"]}
          {...field}
        />
      </div>
      <Title order={3}>Capacity and cost</Title>
      <div className={styles.grid}>
        <NumberInput
          label="Seats"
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
      <Title order={3}>Schedule</Title>
      <div className={styles.grid}>
        <DatePickerInput
          label="Workshop date"
          placeholder="Choose a day"
          defaultValue={empty ? null : "2027-02-20"}
          dropdownType="modal"
          modalProps={{ ...modal, title: "Workshop date" }}
          {...calendar}
          {...clearDay}
        />
        <TimeInput label="Start time" defaultValue={empty ? "" : "15:30"} {...field} />
        <DatePickerInput
          type="range"
          className={styles.full}
          label="Registration window"
          placeholder="Choose start and end dates"
          defaultValue={empty ? [null, null] : ["2027-02-01", "2027-02-15"]}
          dropdownType="modal"
          modalProps={{ ...modal, title: "Registration window" }}
          {...calendar}
          {...clearRange}
        />
      </div>
    </div>
  );
}
