# Ledger page rollout

**Implementation review · 12 December 2026**

The app shell and all five routes use the [Ledger foundation](design-system.md). Settings uses a section index on phones and a side rail on desktop. Money keeps its summary cards on Overview. Task search, personal lists, reminders, refresh details and financial dialogs have separate views and hooks. The architecture check runs across the entire frontend.

Local review covered cross-tab Work only changes, draft retention, a Settings save conflict and a lost transaction response followed by a retry. Financial records and the refresh log used disposable data. Before release, verify the provider sign-in and return flow, live refresh cancellation, and end-to-end writes against a disposable workspace. Check the mobile keyboard and safe areas on physical devices.

## First review — Today → Focus

The first screen should answer three questions. What needs my attention? When is my next meeting? Where can I quickly capture a task?

| | Desktop | Phone |
| --- | --- | --- |
| Navigation | Narrow sidebar with Today, All tasks, Money and Settings. Keep search, New task and Work only accessible. | Bottom navigation with a reachable create action. Keep Work only visible and respect safe areas. |
| Focus | A ranked list takes most of the width. Each row emphasizes the title, one reason it matters and the next action. Show the agenda alongside. | Show the next meeting in one compact row. Tap for the full agenda. Keep the first tasks visible without scrolling through summaries. |
| Task details | Open details in place of the agenda when space allows. Keep the list in view. | Open a full-height detail view. Keep actions reachable with the keyboard open. |
| Return | Restore keyboard focus to the originating row or the next relevant row after completion. | Back closes details and restores the list position and active filters. |

Use typography, alignment and spacing to group related items. Reserve color for meaning and keep secondary actions available on touch. Check the layout with realistic long titles, overdue tasks, an empty agenda and a failed source.

**Review walkthrough.** Capture a task, open it, edit its checklist, schedule it, complete it and return to Focus. Open a task from a direct link. Switch to Work only with a personal item open and verify that private content disappears everywhere. Show the result in light and dark mode at phone and desktop widths. Settle visual density, navigation and detail behavior here before expanding.

## Delivery order

| Stage | Scope | Completion criteria |
| --- | --- | --- |
| 1. Production foundation | Connect Ledger to the app entry point. Scope legacy styles, include migrated files in Tailwind scanning and extend UI checks to new production folders. | Unmigrated routes still work. Both themes, menus, notifications and dialogs render correctly. Playground data and demos stay out of the app. |
| 2. Shell and first workflow | Build the navigation and Focus experience above. Include sign-in, loading, retry, account, appearance, sign-out, global search and task capture. | Complete the first review. Keep other Today views accessible throughout the transition. |
| 3. Shared task workflows and All tasks | Finish task rows, editor, scheduling, recurrence, notes, context, history, priority and complete, reopen and drop actions. Reuse them in All tasks, Today and command search. | Search finds older tasks beyond the recent cache without duplicates. Filters, keyboard shortcuts, direct links and Back work across entry points. |
| 4. Remaining Today views | Add Personal, direct asks, PR reviews, Jira and My PRs, Later and stale, Waiting and FYI. Finish agenda, refresh, setup and source warnings. | Preserve ranking, follow-ups, reminders, pinned notes and lists. Task capture respects the selected scope. All actions still work from their relevant views. |
| 5. Settings and run details | Group Profile, Projects, Sources, Model, Brief, Notifications and Connections into focused sections. Use an index and detail layout on phones. Link run history to refresh progress, source health, logs and cancellation. | Drafts survive section changes. Handle save conflicts and sensitive fields. Verify OAuth return, polling, cancellation, failure recovery and navigation back to history. |
| 6. Money | Start with month selection, masking and Overview. Then migrate Transactions, Bills and planned, People and IOUs, Accounts and savings goals. Move entry, payment, reconciliation and receipt dialogs in small groups. | Direct links open the selected view immediately. Keep summaries on Overview. Preserve forecasts, affordability, export, retry identity and protection against duplicate submissions. Use disposable data for manual review. |
| 7. Cleanup | Remove superseded components, styles and imports as their last consumers move. Finish with a cross-route review and remove remaining legacy theme wiring. | No duplicate app themes or abandoned UI paths. Verify all five routes, signed-out states and privacy transitions together. |

## Working agreements

- **Ownership.** The lead owns the shell, route contracts, shared component interfaces and integration. After the first review, contributors can take independent areas such as remaining Today views, Settings and run details, or Money read views. Assign one owner per file. Sequence changes that share state or components.
- **Team.** Use Astra 6.3 at extra-high effort for the lead and high effort for contributors and reviewers when available. Cap concurrency at ten including the lead, subject to available slots. Keep each change small enough to demonstrate one complete user action. An independent reviewer checks behavior and unnecessary complexity. The lead runs the integrated app and handles final visual polish.
- **Structure.** Keep route files focused on composition. One React component per file. Put effects, state and handlers in feature-local `hooks/` and declarations in `types/`. Split hooks by responsibility. Extend lint checks as code migrates.
- **Reuse.** Start with themed Mantine controls and existing Ledger patterns. Share a domain component when multiple views need the same behavior. The playground collection uses sample-specific columns and local pagination. Keep task search and finance data in their own features.
- **Restraint.** Preserve the Worker API, query behavior and domain rules. Avoid speculative abstractions, pass-through wrappers, mirrored state, extra requests and fallback branches without a real failure case.

## Before merging each change

- [ ] List the old actions and entry points, demonstrate their replacements and identify any intentional behavior changes.
- [ ] Check relevant links and browser history, including `id`, `ctx`, `tab`, `q`, `status`, `month` and `/runs/$runId`. Keep the Connections OAuth return working.
- [ ] Check Work only across navigation, search, open overlays, drafts, caches, notifications, late responses and other tabs. Preserve session isolation.
- [ ] Inspect 320, 390, 768 and 1440 px layouts, light and dark themes, keyboard and touch use, focus restoration, reduced motion, long content, loading, empty and failure states.
- [ ] Run `npm run check`, `npm run typecheck`, `npm run typecheck:full` and `npm run build`. Use manual browser review for the frontend. Add no frontend test suites.
- [ ] Review the diff for redundant code and remove obsolete styles and components once unused.
