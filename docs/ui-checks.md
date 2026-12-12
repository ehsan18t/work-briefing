# UI checks and manual review

Use Node 24 and the project’s locked dependencies. Configure the editor’s Biome extension and
workspace TypeScript. For repository-specific diagnostics, run `npm run check:ui` as an editor task
from the repository root. No additional formatter or linter is needed.

- `npm run check` runs Biome and the UI architecture check. Lefthook checks the exported Git index,
  not unstaged edits. CI runs both checks as well as both TypeScript modes, the production Vite
  build and the existing Worker and Python suites.
- `npm run check:ui -- --inventory` also prints the existing frontend’s migration work by file and
  line. At the foundation baseline, 23 pre-existing files had findings. Recheck before migrating
  a feature; move its files into enforcement as part of that change. No existing Biome or strict
  TypeScript rules are disabled for the old UI.
- `scripts/check-ui.mjs` uses Vite’s TypeScript/JSX parser. The new trees under `web/src/` have this
  import direction: playground → composites or public design-system entry → primitives → foundation.
  Same-layer imports are fine without cycles. Keep application and domain imports out of these
  trees. Production modules must not import the playground. Keep examples out of `web/public/`
  and verify the built assets contain neither the preview entry nor sample data.
- Palette checks cover all of `web/src`, including older pages. They flag literal colors,
  direct Mantine color variables, stock color props and common Tailwind shade utilities.
  Review dynamic color choices and library defaults in both themes.
- The component, state, type and cycle checks cover the app shell, features,
  Today and migrated shared components. Add each remaining route as it moves over.
- Use a single PascalCase component named after its TSX file, with no nested components.
  `playground/main.tsx` only boots the preview. Keep hooks and state in `hooks/`, types in `types/`,
  and network calls out of views. Use color tokens, CSS Modules and the public Mantine styles API.
  Prefer narrowing to assertions. Do not silence diagnostics.

The checks target common syntax, literal import paths and CSS patterns. Reviewers still check
indirect calls, render callbacks, inline handler logic, unnecessary abstractions, and whether
each export has a consumer. File size and complexity are review signals, not hard limits.

## What the checks do not prove

Inspect the running playground manually at 320, 390, 768 and 1440 CSS pixels and either side
of layout changes. Check light, dark and system color modes, zoom, reduced motion, long content,
visible focus, accessible names, error text and touch targets around 44 × 44 CSS pixels. Use
real viewport resizing for portaled overlays. Exercise keyboard selection, Escape, visible close
controls, focus return, pending actions, empty results, failure and retry. Record what was not
verified.

## Visual review before handoff

1. Capture each Today queue, open and closed tasks, every Settings and Money tab,
   the refresh log, sign-in and each playground example at desktop and phone widths
   in both light and dark. Include narrow phones and tablet breakpoints when layout changes.
2. Capture transient regions separately. Include account hover and appearance, filters,
   search results, task menus, drawers, dialogs and the lower sections of long forms.
3. Compare similar controls side by side across routes. Check heights, corners, icon size,
   label alignment, wrapping, hover fills, keyboard focus and sticky bars over the last row.
   Inspect the actual CSS dimensions when two controls look different.
4. Fix shared styles or components first. Recapture all consumers after changes, including
   the opposite theme and screen size. Identify sample data and unverified states in the handoff.

The retired browser suites and their two CI jobs are not replaced. Before migrating product
workflows, use disposable data to check Work-only privacy across tabs, reloads, deep links and
late responses, plus Money retry identity, uncertain submissions, receipts and newer drafts.
Keep `worker/test/money_fixture.ts` and the Worker and Python suites; they do not verify the UI.
