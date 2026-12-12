import { Menu, Stack, Title, UnstyledButton, VisuallyHidden } from "@mantine/core";
import { IconChevronDown } from "@tabler/icons-react";
import { type Brief, type TaskView, TIER_NAMES } from "../../../../shared/types";
import { EmptyState } from "../../components/EmptyState";
import { PersonalNotesSection } from "../../components/PersonalNotesSection";
import { RemindersSection } from "../../components/RemindersSection";
import { TIER_LABEL } from "./constants/labels";
import { Filters } from "./Filters";
import { Focus } from "./Focus";
import { useBriefViews } from "./hooks/useBriefViews";
import { Notes } from "./Notes";
import { TaskSection } from "./TaskSection";
import styles from "./Today.module.css";
import { WorkTasks } from "./WorkTasks";

export function BriefQueue({ brief, tasks }: { brief: Brief; tasks: TaskView[] }) {
  const { currentView, selector, tabs, setTab, openReviews, filters, buckets, workOnly, waitingAndFyiCount } =
    useBriefViews(brief, tasks);
  const view = currentView.id;
  return (
    <section className="tw:min-w-0 tw:@container" aria-labelledby="brief-view">
      <div className={styles.toolbar}>
        <Title order={2} id="brief-view" className="tw:min-w-0">
          <Menu position="bottom-start" width={246} returnFocus>
            <Menu.Target>
              <UnstyledButton ref={selector} className={styles.view}>
                <VisuallyHidden>Brief view</VisuallyHidden>
                {currentView.label}
                <span className="tw:text-body tw:font-medium tw:text-muted tw:tabular-nums">{currentView.count}</span>
                <IconChevronDown aria-hidden className="tw:shrink-0 tw:text-muted" size={18} stroke={1.8} />
              </UnstyledButton>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.RadioGroup value={view} onChange={setTab}>
                {tabs.map(({ id, label, count }) => (
                  <Menu.RadioItem closeMenuOnClick key={id} value={id}>
                    <span className="tw:flex tw:justify-between tw:items-center tw:gap-3">
                      {label}
                      <span className="tw:tabular-nums tw:text-caption">{count}</span>
                    </span>
                  </Menu.RadioItem>
                ))}
              </Menu.RadioGroup>
            </Menu.Dropdown>
          </Menu>
        </Title>
        {view !== "fyi" && <Filters filters={filters} />}
      </div>
      {view === "focus" && <Focus buckets={buckets} filters={filters} openReviews={openReviews} />}
      {!workOnly && (
        <div hidden={view !== "personal"}>
          <Stack gap="lg">
            {view === "personal" &&
              (buckets.personalTasks.length ? (
                TIER_NAMES.map((tier) => (
                  <TaskSection
                    key={tier}
                    title={TIER_LABEL[tier]}
                    tasks={buckets.personalTasks.filter((t) => t.tier === tier)}
                    showScope={false}
                  />
                ))
              ) : (
                <EmptyState
                  message={
                    filters.priority !== "ALL"
                      ? "No personal tasks match this priority filter."
                      : "No open personal tasks. Add one with New task or via your MCP agent."
                  }
                />
              ))}
            <RemindersSection reminders={brief.reminders ?? []} timezone={brief.timezone} />
            <PersonalNotesSection notes={brief.personal_notes ?? []} />
          </Stack>
        </div>
      )}
      {!workOnly && view === "fyi" && <Notes brief={brief} count={waitingAndFyiCount} />}
      {["direct", "tracked", "reviews", "later"].includes(view) && (
        <WorkTasks key={view} view={view} buckets={buckets} byProject={filters.group === "project"} />
      )}
    </section>
  );
}
