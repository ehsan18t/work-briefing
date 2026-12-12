import { Select, Tabs, useMatches, useTabsContext } from "@mantine/core";
import styles from "./SectionNavigation.module.css";
import type { SectionNavigationProps } from "./types/SectionNavigation";

export function SectionNavigation({ label, sections }: SectionNavigationProps) {
  const tabs = useTabsContext();
  const compact = useMatches({ base: true, sm: false });
  if (compact) {
    return (
      <Select
        aria-label={label}
        rightSectionWidth="var(--mantine-spacing-xl)"
        data={sections.map(({ value, label }) => ({ value, label }))}
        value={tabs.value}
        onChange={tabs.onChange}
        allowDeselect={false}
      />
    );
  }
  return (
    <Tabs.List aria-label={label} className={styles.list}>
      {sections.map(({ value, label, icon, badge }) => (
        <Tabs.Tab
          key={value}
          value={value}
          leftSection={icon}
          rightSection={badge}
          classNames={{ tab: styles.tab, tabLabel: "tw:text-start" }}
        >
          {label}
        </Tabs.Tab>
      ))}
    </Tabs.List>
  );
}
