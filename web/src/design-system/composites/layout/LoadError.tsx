import { Button } from "@mantine/core";
import { IconAlertCircle, IconRefresh } from "@tabler/icons-react";
import type { LoadErrorProps } from "../../types/LoadErrorProps";
import styles from "./LoadError.module.css";

export function LoadError({ title, message, onRetry }: LoadErrorProps) {
  return (
    <div className={styles.notice}>
      <IconAlertCircle size={18} stroke={1.8} aria-hidden className="tw:shrink-0 tw:text-danger" />
      <div role="alert" className="tw:min-w-0 tw:flex-1">
        <div className="tw:text-body tw:font-semibold">{title}</div>
        <div className="tw:text-caption tw:text-muted">{message}</div>
      </div>
      {onRetry && (
        <Button
          variant="subtle"
          size="compact-sm"
          leftSection={<IconRefresh size={15} aria-hidden />}
          onClick={onRetry}
        >
          Retry
        </Button>
      )}
    </div>
  );
}
