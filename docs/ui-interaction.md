# Weekly handoff · interaction examples

Choose **Actions** in the playground to open **Weekly handoff**. Everything here is a local example, including
the names. There is no account, delivery, or persistence. Try changing a section, checking
Progress, opening Preview, choosing Full and keeping the draft. Editing the selection
clears the confirmation.

Use Mantine directly, as in [Interaction.tsx](../web/src/playground/interaction/Interaction.tsx).
The gallery owns the example state. Do not import its data, hooks or examples into the app.

| Pattern | Working contract |
| --- | --- |
| Tabs | `<Tabs defaultValue="draft">` starts on Draft. Give the list a name and match each tab’s value to a panel. Tap or use arrows to switch; selection survives. |
| Mixed checkbox | Derive `checked` and `indeterminate` from the controlled group’s values. Include all selects every section from a partial state, then clears all. Space or tap the visible label. |
| Menu | Presets is a tinted button with a chevron, not a hover target. Open with Enter, navigate with arrows, choose with Enter or tap. Cancel or Escape dismisses and returns focus. |
| Button group | Group related actions with an accessible name. Preview is primary, People secondary. Both are named buttons; the focus/hover tooltip adds context, never the only instruction. |
| Popover | Privacy uses a subtle button. Focus goes to Got it. Close with that button or Escape. Keep the text within the viewport. |
| Modal and breadcrumbs | Give the modal a title and name the close button. Handoff leads back to the draft; Preview is the current crumb. Keep draft confirms locally. The red Clear selection is reversible via the checkboxes and does not delete data. |
| Segmented control | `data={["Brief", "Full"]}` selects detail density immediately. Use a named group, arrow keys or tap. The choice lasts for this example. |
| Drawer | People opens a named contributor list. Avatar initials are decorative beside a real name; the badge says Editor. Modal and drawer trap focus, support Escape and visible dismissal, and return focus to their opener. |
| Feedback | Progress has an accessible label, percentage and visible count. Loading pairs a decorative skeleton and spinner with status text. Error has a local retry action. Success uses a non-blocking inline notification, not an alert or timed toast. |
| Layout | Container bounds the measure. Paper provides the tab well. Title and Text establish hierarchy. A single rule separates section choices from actions. Grid stacks the actions below the guidance on narrow screens. |

**States.** Default includes two of three sections. Empty starts at zero, Long wraps the
heading, and Loading is fixed until the state changes. Read-only and Disabled lock selection
and changes, not navigation or preview. The empty preview cannot be kept or cleared.

Manually review each state in both themes and at narrow widths, including zoom, keyboard
focus, reduced motion and the dropdown near the viewport edge. These are review instructions,
not claims of browser or assistive-technology coverage.
