# Ledger · Work Briefing UI

Run `npm ci` with Node 24, then `npm run dev:web`. Open **/playground.html** at the local Vite URL
(usually http://localhost:5173/playground.html). No Worker, credentials, data sync or real examples
are needed. Production still builds only `web/index.html`; never put gallery content under
`web/public` or import it in the app. There is no new app route or change to the live theme.

## Using the playground

Choose System, Light or Dark. Only the playground preference is stored, under
`wb-playground-scheme`. Fluid uses the current window. A fixed width uses a real, same-origin
frame, so a 390 px dialog or dropdown sees the right viewport rather than merely a narrow parent.
Large frames scroll inside the preview. Open separately for a toolbar-free view, for example
`/playground.html?preview&state=error`. Resize that window to review continuous transitions.
Choosing another state or entering/leaving frame mode starts a new local draft.

In **Reference form**, clear the title, try saving, then enter a value. In Error choose a project:
type “Sig”, use arrows and Enter, or tap Signal. An arbitrary search string is not a selection.
Save shows a local pending state for 900 ms, followed by success. There is no API, submission
history or intentional persistence of inputs. Use invented data only, even in the password field.

## Contract

Use Mantine directly. Register `theme` and `cssVariablesResolver` from
`web/src/design-system/theme.ts` on a MantineProvider after importing
`@mantine/core/styles.layer.css` and the shared `base.css`. See
[`playground/main.tsx`](../web/src/playground/main.tsx) for the provider setup. Do not import
the bootstrap into a feature. The development entry is the only consumer in this milestone.

Ledger uses flat surfaces and fine rules. On a 390 px direction study the unboxed field had
40 px more space than a raised, padded card. Reserve elevation for overlays, not every row.
Use a 16/24 system face for body text and inputs, 14/20 labels, 13/18 secondary metadata,
tabular numerals for aligned figures, and 18–20 px line icons with an accessible action label.
The default spacing scale is 8/12/16/24/32 px, radius 8 px and target 44 px at 100% font size.
Use Mantine's spacing, radius and typography props; CSS Modules handle local layout.

- Colors: `--wb-canvas`, `--wb-surface`, `--wb-text`, `--wb-muted`, `--wb-rule` (decorative),
  `--wb-edge` (controls), `--wb-disabled`, `--wb-accent`, `--wb-on-accent`, `--wb-focus`,
  `--wb-success`, `--wb-warning`, `--wb-danger`. Status needs text, not color alone.
- Geometry: `--wb-measure`, `--wb-gutter`, `--wb-bottom`, `--wb-target`; use Mantine defaults for
  breakpoints, shadows and overlay stacking. Adapt local layouts with container queries.
- Motion: press 90 ms, hover 140 ms, toggle 160 ms, popover 180 ms, dialog 220 ms, drawer 260 ms.
  Preserve keyboard focus and honor reduced motion. Never put essential controls behind hover.

| Public control and example | Defaults and behavior |
| --- | --- |
| `<Button type="submit" loading={pending}>Save task</Button>` | Primary filled; outline secondary, subtle quiet, filled `color="red"` destructive. Enter/Space or tap activates. Explain disabled and pending states in adjacent text. |
| `<ActionIcon aria-label="Clear task title" variant="subtle">` | Use an icon only with a programmatic name. Never hide the only action on a phone. Restore focus to the field after clearing. |
| `<TextInput label="Task title" required error={message} />` | Visible labels and optional description; errors belong to the field. Focus the first invalid input, not only the error summary. Read-only is selectable; disabled is not interactive. |
| `<PasswordInput label="Preview code" visibilityToggleButtonProps={{ "aria-label": "Show preview code" }} />` | Hidden by default. Focusable reveal button announces pressed state; use a stable accessible name. |
| `<Select label="Project" data={projects} searchable nothingFoundMessage="No matches" />` | Choose one listed value. Arrows/Enter select, Escape dismisses, tapping an option selects. Keep long values visible outside a single-line field. |
| `<Checkbox label="Review the brief" />` | Use for selection or completion. Space or tap the label toggles. Human-readable text must remain visible when checked. |
| `<Switch label="Remind me" />` | Change a setting immediately in the sample. Space or tap toggles. Preserve a stable label. |
| `<Radio.Group label="Schedule">` with labeled `Radio` children | Exactly one choice; Tab to the group, arrows to change, tap the desired label. Disable the group when immutable. |

Keep a single named component per TSX file; put handlers, state and effects in its owning hook.
Use existing Mantine APIs before adding wrappers. See [architecture and review checks](ui-checks.md)
for the staged and CI rules and the hands-on review checklist. A static build cannot confirm
keyboard behavior, touch, focus restoration, assistive technology output or motion.
