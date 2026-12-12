# Work Briefing frontend redesign

**Status — planning, 12 December 2026.** This document defines the direction and the proposed implementation sequence. Implementation starts separately. Earlier experiments in the working tree are candidates for review. They do not establish the new visual design.

## What success looks like

Someone opening Today on a phone can see what needs attention, find the next meeting, and capture or schedule a task without hunting through controls. Someone following a link to Transactions lands on their transactions. Someone adding a feature can build it from documented components without inventing another spacing scale, interaction, or data layer.

Start from the jobs people need to do. Keep React, TypeScript, Mantine, TanStack Query and Router, the Worker API and the shared domain contracts. Reconsider the visual hierarchy, navigation, density and responsive behavior from scratch. Inventory existing workflows before removing their UI.

## Decisions and open choices

| Agreed direction | Implementation consequence |
| --- | --- |
| Foundations first | Establish the stylesheet, tokens and interaction rules before components. Review the components in isolation before assembling pages. |
| One component per file | Give each React component a named file. Extract nested components, hooks, handlers and type declarations. |
| Reuse at the right level | Customize Mantine through its theme and public styling APIs. Introduce a wrapper when it defines behavior or a meaningful contract. |
| Mobile is a first-class layout | Design touch, keyboard and desktop interactions for each pattern. Share data and actions across layouts. |
| No automated frontend tests | Remove the browser suites and their dedicated CI jobs during implementation. Retain backend and shared-domain coverage. Use static checks and manual visual review for the frontend. |
| Bounded parallel work | Use GPT-6.3 Astra (`gpt-6.3-astra`) at medium effort. Start with two independent sub-agents. Use a third only when its work is independent and usage permits. |

**First design discussion.** Compare two visual directions using the same task row, searchable field, primary action and error state at phone and desktop sizes. Decide density, typography, surface treatment, color and motion together. Choose how much variant customization consumers get. The suggested default is a small set of named variants, with additional variants introduced in the design system. The component catalog, numerical targets and batches below are proposals to refine as we learn.

## 1. Build the visual foundation

Keep foundational CSS small. Define semantic tokens once and expose them through the Mantine theme and CSS variables. Component styles live in CSS Modules. Keep global rules for defaults, focus, typography, color scheme and shared accessibility behavior.

| Token family | Decisions to make |
| --- | --- |
| Color and appearance | Canvas, raised surfaces, text hierarchy, borders, accent, focus, success, warning, danger and disabled states. Support light, dark and system modes. |
| Type and icons | Font families, readable type scale, line heights, weights, numeric alignment, icon sizes and stroke widths. |
| Geometry | Spacing scale, control heights, radii, elevation, content widths, breakpoints, safe areas and overlay stacking order. |
| Interaction | Hover, press, keyboard focus, pending, validation, disabled and read-only treatments. Include touch feedback and visible labels. |
| Motion | Shared durations and easing. Prefer opacity and transforms, avoid layout jumps and honor reduced motion. Start with CSS and Mantine transitions. |

Proposed motion ranges in milliseconds are 80–100 for a press, 120–150 for hover, 150–180 for toggles, 160–200 for dropdowns, 180–220 for expansion, 200–250 for dialogs and 250–300 for drawers. Tune them on real interactions. Actions should respond immediately.

## 2. Design the component library

Use a lightweight development-only playground with local example data. Exclude its entry point, sample data and dependencies from production. Provide appearance, viewport and state controls. Start with a representative form before multiplying one design across the catalog.

For each component document its purpose, variants, props, defaults, keyboard and touch behavior, responsive layout, accessible name, focus behavior and usage example. Show applicable default, hover, pressed, focused, selected, disabled, read-only, loading, empty, error and success states. Include long labels, validation text and narrow layouts. Demonstrate how consumers handle asynchronous results.

### Primitives

| Family | Planned controls and key behaviors |
| --- | --- |
| Actions | Button, icon button, button group. Define primary, secondary, quiet and destructive actions, pending state and accessible icon labels. |
| Text and numbers | Text, password, multiline, numeric and currency inputs. Define labels, help, errors, units, precision and clearing. |
| Selection | Select, searchable select, multi-select, autocomplete and tags. Cover keyboard navigation, no results, remote loading, clearing and long selections. |
| Choice and time | Checkbox including mixed state, switch, radio group, segmented control, date, time and range pickers. Distinguish selecting items from applying a setting immediately. |
| Navigation and overlays | Tabs, breadcrumbs, menu, tooltip, popover, modal and drawer. Restore focus on close and support Escape, visible dismissal and touch. |
| Feedback and layout | Alert, notification, progress, skeleton, spinner, badge, avatar, divider, typography, stack, grid, container and surface. Document which Mantine defaults are sufficient. |

### Composite components

Combine primitives around reusable interactions. Define the data and event contracts first. Keep domain names and API requests out of this layer.

- **Collections** — DataTable, DataList, pagination, selection, sorting and a responsive list alternative. Add a board or timeline when workflows demonstrate reuse.
- **Finding and filtering** — SearchBar, FilterBar, applied filters and clear actions. Keep selected values visible after a mobile sheet closes.
- **Forms and feedback** — FormSection, confirmation dialog, empty, error and retry states.
- **Navigation and detail** — PageHeader, DetailPanel and ResponsiveDialog. Preserve selection, focus, drafts and scroll when switching layouts.

### Features and pages

Feature components give these patterns product meaning. Examples include TaskRow, TaskChecklist, TaskSchedulePicker, MeetingAgenda, TransactionList, BillPaymentForm and ProjectConfiguration. Pages compose these components and choose the layout. Promote a feature pattern to a composite when its shared behavior is understood.

## 3. Keep ownership clear

```text
web/src/
  app/              providers, layouts, routes
  design-system/    tokens, theme, styles, primitives, composites
  features/
    tasks/          components, hooks, types, api, utils, constants
    money/          same conventions
    settings/       same conventions
  pages/            route-level composition
  shared/           cross-feature hooks, types, utilities and constants
```

Create directories when needed. Keep a component's CSS Module beside its TSX file. Place local hooks and types under the nearest owning feature or component. Keep shared API contracts in the repository's existing `shared/` directory.

- **TSX** renders one component, reads props and calls its owning hooks. Bind returned actions to events. Keep state, effects, handlers, persistence and orchestration in `hooks/`.
- **Hooks** own one responsibility each. Split loading, draft management and submission when they evolve independently. Keep pure transformations in `utils/` and requests in `api/`. Avoid copying query results into local state unless editing a draft.
- **Types** and interfaces live in `types/`. Static options and configuration belong in `constants/`. Reuse the existing domain types.
- **Dependencies** flow from pages to features to composites to primitives to tokens. Lower layers cannot depend on application routes or features. Use public entry points for cross-feature access. Avoid circular imports.

### Enforcement during migration

Keep Biome and strict TypeScript. Check their existing coverage first. Add targeted syntax-tree or import checks for missing rules and wire them into the editor where supported, local checks, the staged snapshot and CI. Avoid overlapping formatters and linters.

1. Enforce one component per file, no nested component definitions, hook and type placement, no direct network calls in views, and allowed import directions.
2. Reject unused code, explicit `any`, non-null assertions, unjustified suppression directives, avoidable assertions and dependency cycles. Flag raw color literals outside tokens and styling that reaches into private Mantine markup.
3. Review business logic leaking into views, unnecessary effects, imperative DOM work, duplicate state and abstractions with no clear consumer. Some of these need human judgment.
4. Start with new and migrated files. Inventory remaining violations by path and reduce the list with every migration. Do not suppress the entire existing frontend.

Proposed thresholds follow. Measure their effect before turning warnings into errors. Review exceptions for declarative configuration. Splitting a function solely to satisfy a count can make it harder to follow.

| Measure | Warn | Error |
| --- | ---: | ---: |
| Page lines | 100 | 150 |
| Component, hook, utility or CSS Module lines | 150 | 250 |
| Function lines excluding JSX | 40 | 70 |
| Nesting depth | 3 | 4 |
| Cyclomatic complexity | 8 | 12 |

## 4. Design the responsive experience

| Desktop pattern | Phone pattern |
| --- | --- |
| Persistent navigation with keyboard shortcuts | Reachable bottom navigation with visible labels |
| Task list and contextual agenda | Prioritized list, compact next meeting and expandable agenda |
| Side inspector | Full-screen details with reachable actions and predictable Back |
| Table with aligned numeric columns | Stacked rows keeping the identifying label, amount and actions together |
| Inline filters and multi-column forms | Filter sheet, single-column form and controls clear of the software keyboard |
| Context menu or dialog | Touch-friendly menu, bottom sheet or full-screen form based on task length |

Use these as starting patterns. Review at 320, 390, 768 and 1440 CSS pixels, plus intermediate widths where layout changes. Aim for 44 by 44 CSS pixel touch targets. Check contrast, zoom, tab order, screen-reader labels, reduced motion, long content and empty, loading, failure and populated views. Avoid hidden hover-only actions and page-wide horizontal scrolling.

## 5. Execute in independent batches

One coordinator owns shared interfaces, integration, usage tracking and the final review. Each worker gets one coherent outcome, a small list of relevant files, exclusive write paths, dependencies, exclusions and acceptance criteria. Ask for a short handoff listing changes, verification and remaining risks. Workers should not independently redesign tokens, edit a shared registry or duplicate a full-repository investigation.

A good assignment covers one control family, such as Select, SearchableSelect and MultiSelect with shared option behavior and playground examples. Merge trivial tasks sharing the same context. Split an assignment when it spans unrelated workflows, needs another worker's unfinished API or cannot be reviewed in one focused pass.

| Batch | Independent assignments | Exit condition |
| --- | --- | --- |
| 0. Planning | Coordinator inventories workflows, local experiments and dependencies. Compare visual directions with the owner. | Agree visual direction, public component conventions and first review sample. |
| 1. Foundation | A owns tokens, base styles and theme. B owns architecture checks and frontend test retirement. | Theme renders in both modes. Frontend-only CI jobs are removed. Existing backend checks remain. |
| 2. Playground and first controls | A owns the development gallery and state controls. B owns buttons, text fields and choice controls. Agree the example format first. | Review one realistic form on phone and desktop. Refine tokens before expansion. |
| 3. Remaining primitives | A owns selection controls. B owns numeric, date and time controls. Later pair overlays and navigation with feedback and layout. | Catalog covers required states and interactions. |
| 4. Composites | Pair collections with search and filters, then forms and feedback with responsive detail panels. | Reusable examples work with unrelated data shapes. |
| 5. Shell and features | Pair application navigation and presentation mode with task capture and editing. Follow with agenda and context, personal lists and reminders, Money and Settings in separate assignments. | Feature components are ready to compose. Shared contracts and protected behaviors are reviewed. |
| 6. Pages and polish | Assemble Today and Tasks first. Follow with Money, Settings, refresh history and sign-in. Review each workflow before retiring its old UI. | Manual review complete, unused code removed, static checks and production build pass. |

Rows can span several rounds. Run two workers by default. A third is useful only with stable contracts and separate files. Serialize shared changes. After each round, integrate once, review the combined diff, record the next starting point and avoid repeating context in subsequent assignments.

### Usage and stopping policy

Read the account's five-hour and weekly meters before and after the first pair, including integration. Estimate the next round using the observed percentage-point changes and comparable work. Recheck after each round. Other sessions and window resets can distort those measurements. Treat tiny or rounded changes as inconclusive.

A proposed reserve is 20% of each allowance for integration, fixes and other work. Reduce concurrency or end at a working checkpoint if another round would consume that reserve. Record finished work, outstanding decisions, owned paths and the next independent pair. Keep account details and live usage figures out of the repository.

## 6. Protect the workflows

Retire `tests/browser/` and the dedicated `money-web-qa.yml` and `work-only-web-qa.yml` workflows together during implementation. Do not add replacement frontend test suites. Keep Worker and Python tests, including the shared Worker money fixture. Browser regression coverage for presentation privacy and uncertain payment outcomes will be lost. Give those interactions deliberate manual attention using disposable data.

| Area | Manual review before accepting a migrated workflow |
| --- | --- |
| Today and Tasks | Respect server ranking, future plans, recurrence and time zones. Keep Personal a single destination with matching capture defaults. Preserve reviews, direct asks, tracked work, deferred items, waiting items, filters, checklists and links. |
| Work only | Enter and exit across tabs, open drawers, reloads, direct links and late requests. Check that private content, agenda, notifications, history and mixed search results stay hidden. Keep the existing session reset and route guards. |
| Navigation and capture | Preserve deep links, scroll restoration, keyboard shortcuts and mobile dismissal. Verify task, list, reminder, search and meeting-context flows. |
| Money | Keep summaries on Overview. Preserve privacy masking, month selection, payment receipts, retry identity, uncertain submission locks and late-response handling. Confirm destructive actions. |
| Settings and refresh | Keep unsaved drafts across sections, version conflict handling, connection return links, refresh progress, actionable errors and run details. |

For each integrated batch run the repository's lint and type checks and a Vite production build. Review changed interactions with synthetic data. Record what was checked and any unverified behavior. Remove obsolete paths only after their replacement works. Keep each checkpoint small enough to review and revert independently.
