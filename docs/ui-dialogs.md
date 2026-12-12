# Dialogs and inspection

Choose **Patterns** in the playground. Use the [sample collection](../web/src/playground/patterns/SampleCollection.tsx) in the
development playground to open a row, add one or reset the local example. Keep the launcher
mounted and focusable when the panel closes. Open only one overlay at a time.

All three [components](../web/src/design-system/composites/dialogs/) take controlled
`opened: boolean`, `onClose: () => void`, a nonempty `title: string` and `children: ReactNode`.
The title names the dialog. Mantine handles focus trapping, Escape, outside click, scroll locking
and focus return. The header includes a labeled close button. Titles wrap, and the header and
body allow for phone safe areas.

- **DetailPanel**: `<DetailPanel opened={inspecting} onClose={close} title={row.title}>…</DetailPanel>`.
  Open from a row’s named button. It is a modal right-side inspector at the theme’s small
  breakpoint and above, full width below it. Background interaction is intentionally blocked.
- **ResponsiveDialog**: use for a form. Place `data-autofocus` on its first meaningful field.
  Centered at wider widths, full-screen below the small breakpoint. The caller handles validation,
  submit, cancel and any draft that should survive dismissal.
- **ConfirmDialog**: explain the loss in the body, supply a precise `confirmLabel` such as
  “Remove additions” and handle `onConfirm: () => void`. Only that button invokes the action.
  The caller closes after success. Initial focus is on Cancel; Escape, Cancel and the close
  button call `onClose` without confirming. This contract does not manage pending requests.

Resize an open form or inspector across 48em. Only layout props change, not the mounted
component or its key. Check the draft, scroll position and focused control, then Tab and
Shift+Tab through the overlay. Dismiss by keyboard and touch, and verify focus returns.
Use a long title, zoom and the software keyboard to check reachability.

In the sample form, the category menu stays inside the dialog's focus boundary. Open
the menu with the keyboard and verify Escape closes the list before the dialog.
