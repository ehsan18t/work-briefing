import { Modal, useMatches } from "@mantine/core";
import styles from "./Dialog.module.css";
import type { DialogProps } from "./types/Dialog";

export function ResponsiveDialog({ opened, onClose, title, children }: DialogProps) {
  const fullScreen = useMatches({ base: true, sm: false });

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={title}
      fullScreen={fullScreen}
      radius="md"
      centered
      classNames={styles}
      closeButtonProps={{ "aria-label": "Close dialog" }}
    >
      {children}
    </Modal>
  );
}
