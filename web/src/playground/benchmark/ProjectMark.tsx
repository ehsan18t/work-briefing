import { IconGlobe, IconNotes, IconSearch, IconSettings } from "@tabler/icons-react";
import styles from "./Benchmark.module.css";

export function ProjectMark({ project }: { project: string | null }) {
  if (project === "Signal") {
    return (
      <svg className={styles.signal} width="20" height="20" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
        <g transform="skewX(-12)">
          <rect x="4" y="11" width="4" height="7" rx="1.5" opacity="0.55" />
          <rect x="10" y="6" width="4" height="12" rx="1.5" opacity="0.78" />
          <rect x="16" y="2" width="4" height="16" rx="1.5" />
        </g>
      </svg>
    );
  }
  const Icon = !project
    ? IconSearch
    : project === "Operations"
      ? IconSettings
      : project === "Field notes"
        ? IconNotes
        : IconGlobe;
  return <Icon size={20} aria-hidden="true" />;
}
