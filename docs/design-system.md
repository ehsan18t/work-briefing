# Ledger · Work Briefing UI

Run `npm ci` with Node 24, then `npm run dev:web`. Open **/playground.html** at the local Vite URL
(usually http://localhost:5173/playground.html). No Worker, credentials, data sync or real examples
are needed. Production still builds only `web/index.html`; never put gallery content under
`web/public` or import it in the app. The app and playground share the Ledger theme and store appearance preferences separately.

## Using the playground

Choose System, Light or Dark. Only the playground preference is stored, under
`wb-playground-scheme`. Fluid uses the current window. A fixed width uses a real, same-origin
frame, so a 390 px dialog or dropdown sees the right viewport rather than merely a narrow parent.
Large frames scroll inside the preview. Open separately for a toolbar-free view, for example
`/playground.html?preview&state=error`. Resize that window to review continuous transitions.
Choosing another example or state, or entering/leaving frame mode, starts a new local draft.

| Example | What to try |
| --- | --- |
| Task details | Start at `/playground.html?example=benchmark&preview`. Edit the title, choose a project, remove a team and change the two independent settings. |
| Form | Edit the reference task, validate fields, submit and wait for local feedback. |
| [Fields](ui-fields.md) | Search venues, edit multiple values, enter a budget, choose a day and a date range. |
| [Actions](ui-interaction.md) | Change a weekly handoff, inspect progress, open presets, switch detail and preview. |
| [Patterns](ui-collection.md) | Compare Sessions with Rooms, search, select across pages, inspect an item, add a row and confirm a reset. See [dialogs](ui-dialogs.md). |

To open a specific starting point, use e.g. `/playground.html?example=patterns&state=error`.
Example keys are `benchmark`, `form`, `fields`, `actions`, `patterns`. States are `default`, `empty`, `long`,
`error`, `loading`, `success`, `disabled` and `readonly`. Use Default to exercise real local changes;
Loading holds the pending appearance for inspection. Use the controls themselves to examine
focus, hover and press rather than toggling a simulated screenshot.

In **Reference form**, clear the title, try saving, then enter a value. In Error choose a project:
type “Sig”, use arrows and Enter, or tap Signal. An arbitrary search string is not a selection.
Save shows a local pending state for 900 ms, followed by success. There is no API, submission
history or intentional persistence of inputs. Use invented data only, even in the password field.

## Contract

Use Mantine directly. Register `theme` and `cssVariablesResolver` from
`web/src/design-system/theme.ts` on a MantineProvider after importing
`@mantine/core/styles.layer.css`, `@mantine/dates/styles.layer.css` for dates and the shared `base.css`. See
[`playground/main.tsx`](../web/src/playground/main.tsx) for the provider setup. Do not import
the bootstrap into a feature. The [app entry](../web/src/main.tsx) also loads notifications and compatibility styles for older routes.

Task details is the visual reference. Let the editable title carry the hierarchy. Keep groups
unboxed and reserve fine rules for major divisions. Fields sit on softly shaded surfaces rather
than permanent outlines. Use icons to distinguish the project, team and reminder at a glance.
Use 22 px page titles, 18 px section headings, 14/20 body text,
13/18 desktop inputs and labels, and 12/17 secondary metadata. Use tabular numerals for aligned figures
and 16–18 px line icons with accessible action labels. The spacing scale is 6/10/16/20/28 px.
Use `--wb-target` for hit areas (36 px desktop, 44 px on narrow screens and coarse pointers).
Single-line inputs, menu rows, dropdown options and square icon actions share a visible height. At widths
from 375 to 767 px, use 38 px controls with 14 px input text. Elsewhere, use 36 px controls
with 13 px input text. Text buttons are 30 px tall below 375 px and 32 px otherwise.
Transparent borders keep the full button and input targets clickable. Adjacent menu and dropdown
rows use their visible height as the target and grow for wrapped text. Single-line buttons share label,
icon and padding tokens in `design-system/base.css`. Let longer labels wrap when necessary.
Use the Mantine section slots for icons and keep visible labels for ambiguous actions.
`check:ui` warns about local sizing props on Button and ActionIcon. Focused editable text
on iOS uses 16 px. These sizes assume the default browser font size.
Use Mantine for behavior, semantics, and control slots. Start styling with literal `tw:`
utilities for layout, spacing, color, type, and ordinary responsive states. For example, put
`tw:@container` on a form and `tw:grid tw:grid-cols-1 tw:@xl:grid-cols-2 tw:gap-6` on its
field group. The second column appears at 36rem of **form width**, not viewport width.
Reuse a short, named class string for repeated groups. Do not construct partial class names.

Prefer Ledger aliases such as `tw:bg-surface`, `tw:text-ink`, `tw:border-rule`, `tw:text-muted`,
`tw:text-accent`, `tw:min-h-target` and `tw:px-gutter` over literal color and size overrides.
`tw:text-caption`, `tw:text-body` and `tw:text-field` select the 13, 14 and 16px sizes without
changing inherited line height. Retain Mantine size props where they also set line height.
Use CSS Modules for the remaining custom geometry, state-dependent Mantine overrides, and
forced colors. Keep each declaration in one place; avoid `@apply` and competing utility and
component declarations.

Both entries use [Tailwind](../web/src/design-system/tailwind.css) after Mantine's
layered styles. The shared stylesheet scans the app, pages, components, features and design system.
The preview adds its own sources in [playground.css](../web/src/playground/playground.css). Preflight is
omitted so the utilities do not reset Mantine controls.

- Colors: `--wb-canvas`, `--wb-surface`, `--wb-text`, `--wb-muted`, `--wb-rule` (decorative),
  `--wb-edge` (controls), `--wb-disabled`, `--wb-accent`, `--wb-on-accent`, `--wb-focus`,
  `--wb-success`, `--wb-warning`, `--wb-danger`. Status needs text, not color alone.
- Change `brand` in [colors.ts](../web/src/design-system/tokens/colors.ts) to update both
  themes. The logo and primary actions pair `--wb-brand` with `--wb-on-brand`. Links,
  focus and selections use shades derived from the same value. Recheck contrast in
  both modes when changing the brand.
- Use `accent`, `neutral`, `success`, `warning` or `danger` for Mantine color props and
  notifications. Use `c="dimmed"` for secondary text. CSS and Tailwind use the same
  semantic colors. Keep raw palette values in the token file and library mappings in
  [theme.ts](../web/src/design-system/theme.ts).
- Fields: use `--wb-well` (surface by default; set to `var(--wb-canvas)` on a light or dark
  surface), `--wb-tint` for hover/selected fills and `--wb-halo` for the outer focus glow.
  Match single-line inputs to the adjacent buttons. Keep labels visible, make decorative input
  sections pointer-transparent and name interactive sections. A clear action needs a
  keyboard stop and must send focus back to the edited field.
- Geometry: `--wb-measure`, `--wb-gutter`, `--wb-bottom`, `--wb-target`; use Mantine defaults for
  breakpoints, shadows and overlay stacking. Adapt local layouts with container queries.
- Motion: press 90 ms, hover 140 ms, toggle 160 ms, popover 180 ms, dialog 220 ms, drawer 260 ms.
  Preserve keyboard focus and honor reduced motion. Never put essential controls behind hover.

| Public control and example | Defaults and behavior |
| --- | --- |
| `<Button type="submit" loading={pending}>Save task</Button>` | Use filled for primary actions, outline for secondary actions and `color="danger"` for destructive actions. Enter/Space or tap activates. Explain disabled and pending states in adjacent text. |
| `<ActionIcon aria-label="Clear task title" variant="subtle">` | Use an icon only with a programmatic name. Never hide the only action on a phone. Restore focus to the field after clearing. |
| `<TextInput label="Task title" required error={message} />` | Visible labels and optional description; errors belong to the field. Focus the first invalid input, not only the error summary. Read-only is selectable; disabled is not interactive. |
| `<PasswordInput label="Preview code" visibilityToggleButtonProps={{ "aria-label": "Show preview code" }} />` | Hidden by default. Focusable reveal button announces pressed state; use a stable accessible name. |
| `<SearchSelect label="Project" data={projects} />` | Typing replaces the selected label. Arrows and Enter choose a result. Escape restores the saved label. Use `Select` for short lists without search. |
| `<Checkbox label="Review the brief" />` | Use the rounded square for selection and `CompletionCheckbox` for tasks. Space or tap the label toggles. Keep the label readable when checked. |
| `<Switch label="Remind me" />` | Change a setting immediately in the sample. Space or tap toggles. Preserve a stable label. |
| `<Radio.Group label="Schedule">` with labeled `Radio` children | Exactly one choice; Tab to the group, arrows to change, tap the desired label. Disable the group when immutable. |

Use [SearchSelect](../web/src/design-system/primitives/SearchSelect.tsx) for one searchable
value and the themed `MultiSelect` for several. Local lists highlight the first match even
when a paste opens the menu and removes the old selection from the results. Verify with
“Oper” → Enter → Tab: the project stays Operations. Do not transfer this policy to a free-text
or remote suggestion list. Options grow as labels wrap. Keep selected
labels in 24 px pills with named removal buttons that use the shared target size and 12 px glyphs. With a custom
`renderPill`, explicitly unhide each remove button from assistive technology, allow Tab,
restore focus to the input after removal and omit removal for locked values.

Center checkboxes and row actions vertically against the entire item, including metadata and
wrapped titles. Use the row layout for alignment. Keep the activation area at the shared target size.

Keep a single named component per TSX file; put handlers, state and effects in its owning hook.
Use existing Mantine APIs before adding wrappers. See [architecture and review checks](ui-checks.md)
for the staged and CI rules and the hands-on review checklist. A static build cannot confirm
keyboard behavior, touch, focus restoration, assistive technology output or motion.


## Composing the examples

- [FieldGroup](../web/src/design-system/composites/layout/FieldGroup.tsx) aligns related
  inputs and actions. Columns stack automatically when each field would get less than 12rem.
- [SectionNavigation](../web/src/design-system/composites/layout/SectionNavigation.tsx)
  uses the same section list and active tab for desktop tabs and a phone picker.
- [ListFilters](../web/src/design-system/composites/layout/ListFilters.tsx) shows inline
  filters on desktop. Below 48em the same controls open in a bottom sheet. Keep values in
  the list hook so they survive closing the sheet. Show the active count and let Reset
  restore the defaults. Verify dropdown placement while the sheet is open.
- [ResponsiveDialog](../web/src/design-system/composites/dialogs/ResponsiveDialog.tsx)
  handles standard forms in a centered desktop modal or full-screen phone dialog.
- [PageHeader](../web/src/design-system/composites/layout/PageHeader.tsx) pairs the page title
  with an optional `description` and `action`. It renders an h1 by default. Pass `order={2}`
  for a section under an existing page title.
- [FormSection](../web/src/design-system/composites/layout/FormSection.tsx) groups related fields
  under a native fieldset, with a visible `legend` and programmatically associated `hint`. Pass
  labeled controls as children. It uses a single column, never a separate focus trap.
- [SampleCollection](../web/src/playground/patterns/SampleCollection.tsx) demonstrates how to
  handle empty, unavailable, retry, loading and success around the same collection instance.
  Empty and Error can recover: activate **Load examples** or **Retry**; focus moves to Add.
  Disabled blocks edits and Read-only omits editing actions; filtering and inspection remain local.
  Add validates the first invalid field before inserting a local row. Confirming Reset restores the
  initial rows and clears filters, selection and paging. Cancel or Escape discards the open draft.
- Adapt source records at the caller. [Sessions and rooms](../web/src/playground/patterns/constants/datasets.ts)
  have different identifiers, names, grouping keys and quantities. Neither record shape belongs
  in the design system. Use each named component’s module directly; no feature import, registry
  of wrappers or additional request layer is required.

## Handoff

Review at 320, 390, 768 and 1440 CSS pixels, then resize an open editor and inspector around
48em. Check the collection on either side of 38rem **of container width**. Try both schemes,
System, 200% zoom and reduced motion. Confirm actual screen-reader names and table navigation,
touch targets, date-range dismissal, the mobile filter sheet and keyboard focus after retry,
clear, next/previous, cancel, save and reset. Verify that no full page scrolls horizontally;
the intentionally wide fixed preview is independently scrollable.

Do not start page assembly from these examples. The app shell, live queries, data mutations,
boards and timelines remain out of scope. See [UI checks](ui-checks.md) before a migration.
