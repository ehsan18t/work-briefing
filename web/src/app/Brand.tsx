import { Link } from "@tanstack/react-router";
import styles from "./Shell.module.css";

export function Brand() {
  return (
    <Link to="/" className={styles.brand} aria-label="Work Briefing home">
      <svg viewBox="0 0 36 36" width="29" height="29" fill="var(--wb-on-brand)" aria-hidden="true">
        <rect width="36" height="36" rx="10" fill="var(--wb-brand)" />
        <path d="M8 11h20L18 18H8zm0 10h10l-7 5H8z" />
        <path d="M21 19.5 28 15v10H14z" opacity=".68" />
      </svg>
      <span>Work Briefing</span>
    </Link>
  );
}
