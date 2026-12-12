import { UnstyledButton } from "@mantine/core";
import { IconBriefcase, IconChecklist, IconSearch, IconSettings, IconSun, IconWallet } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { NewTask } from "../components/NewTask";
import { Account } from "./Account";
import { Brand } from "./Brand";
import styles from "./Shell.module.css";
import type { NavigationProps } from "./types/navigation";

const links = [
  { to: "/", label: "Today", icon: IconSun },
  { to: "/tasks", label: "All tasks", icon: IconChecklist },
  { to: "/money", label: "Money", icon: IconWallet },
  { to: "/settings", label: "Settings", icon: IconSettings },
] as const;

export function Navigation({ user, logout, openSearch, workOnly, toggleScope }: NavigationProps) {
  return (
    <header className={styles.rail}>
      <Brand />
      <UnstyledButton
        className={styles.search}
        onClick={openSearch}
        aria-label="Search or add"
        aria-keyshortcuts="Control+k Meta+k"
      >
        <IconSearch aria-hidden size={18} stroke={1.75} />
        <span>Search</span>
        <kbd>{navigator.platform.startsWith("Mac") ? "⌘ K" : "Ctrl K"}</kbd>
      </UnstyledButton>
      <nav aria-label="Main navigation" className={styles.nav}>
        <div className={styles.create}>
          <NewTask />
        </div>
        {links
          .filter((link) => !workOnly || link.to === "/" || link.to === "/tasks")
          .map(({ to, label, icon: Icon }) => (
            <Link key={to} to={to} activeOptions={{ exact: true, includeSearch: false }} className={styles.link}>
              <Icon size={18} stroke={1.75} aria-hidden />
              {label}
            </Link>
          ))}
      </nav>
      <UnstyledButton
        className={styles.scope}
        aria-pressed={workOnly}
        onClick={toggleScope}
        title={workOnly ? "Show all workspace content" : "Hide personal content while presenting"}
      >
        <IconBriefcase size={18} stroke={1.75} aria-hidden />
        {workOnly ? "Exit work only" : "Work only"}
        <span className={styles.indicator} aria-hidden />
      </UnstyledButton>
      {!workOnly && <Account user={user} logout={logout} />}
    </header>
  );
}
