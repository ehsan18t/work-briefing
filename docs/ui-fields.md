# Fields · local workshop

Open **Fields** in [the development playground](design-system.md). Each value is a local example,
not a booking or a calculated total. Switching state resets these examples. Empty starts unfilled;
Disabled locks the controls. Read-only preserves text selection and disables calendar launchers.
Long, Loading, Error and Success exercise the venue field. Error also starts without a workshop
date. Choosing a day clears its message. Use Default for live interactions.

## Choices

- **Format** — `<Select label="Format" data={formats} />` restricts the value to one option.
  Open with a click, tap or arrow key. Move with arrows, press Enter to select or Escape to close.
  Online is unavailable. Selecting the active format again deselects it.
- **Venue** — use `SearchSelect` with `clearable`, `value` and `onChange` when a saved selection and query
  differ. Clear the example, type “studio” and wait 350 ms. The sample withholds options while
  typing; there is no remote request. “xyz” shows no matches. A query alone is not a selection.
  Choose an available result to resolve Error. The named clear button returns focus to the field.
  The selected label also wraps below the input. Loading pins the wait state.
- **Invited teams** — `<MultiSelect data={teams} />` holds a list of known values.
  Choose multiple options, tap a pill’s remove control or press Backspace with an empty search
  to remove the last item. Escape closes the list without clearing committed selections.
  The static list highlights its first match on opening and filtering. Venue waits for results instead.
- **Equipment** — `<Autocomplete data={equipment} />` suggests choices but accepts custom text.
  **Topics** uses `<TagsInput data={topics} />` for free-form values. Type a comma, press Enter
  or blur to commit; duplicates are ignored. Backspace on an empty input removes the last topic.
  Teams and topics use 24px chips with named removal buttons sized to the current input target. Tab to one and press Enter or
  Space to remove its value and return focus to the corresponding field. Locked chips omit the button.

## Quantities, notes and time

- Seats use `<NumberInput allowDecimal={false} allowNegative={false} hideControls />`. Type a
  whole number or step with arrows. Budget adds `decimalScale={2} fixedDecimalScale` with a
  taka prefix and lakh grouping. This is formatting only; incomplete edits can be strings.
  No ledger conversion or rounding policy is implied.
- `<Textarea autosize minRows={2} maxRows={5} />` preserves newlines and scrolls beyond five rows.
- `<DatePickerInput dropdownType="modal" />` opens a labeled calendar on tap, Enter or Space.
  Tab through navigation, use the arrows inside the calendar and Enter to pick. With `type="range"`,
  pick both endpoints. Closing an incomplete range clears it. Escape or the visible close button
  dismisses the modal; focus returns to its launcher. Clear buttons are named separately.
  The underline marks today. Filled endpoints frame a tinted range. Day buttons expose today's
  date and selected endpoints with `aria-current` and `aria-pressed`.
  Dates are local calendar strings, not UTC instants. `<TimeInput defaultValue="15:30" />` uses
  the browser's native minute control; keyboard segments and touch picker depend on the device.

The grid becomes two columns at 36rem of available space. The calendar keeps seven days visible:
at 320px the modal reduces side padding before shrinking any 44px day, navigation or clear target. Review keyboard, touch and long text
in both schemes before adopting these examples on product pages.
