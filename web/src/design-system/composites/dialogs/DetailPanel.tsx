import { Drawer, useMatches } from "@mantine/core";
import styles from "./Dialog.module.css";
import type { DialogProps } from "./types/Dialog";

export function DetailPanel({ opened, onClose, title, children }: DialogProps) {
  const size = useMatches({ base: "100%", sm: "md" });

  return (
    <Drawer
      opened={opened}
      onClose={onClose}
      title={title}
      position="right"
      size={size}
      padding="lg"
      classNames={styles}
      styles={{ header: { position: "static" } }}
      closeButtonProps={{ "aria-label": "Close details" }}
    >
      {children}
    </Drawer>
  );
}
