import { Drawer, useMatches } from "@mantine/core";
import { dialogStyles } from "./dialogStyles";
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
      classNames={{ ...dialogStyles, header: `${dialogStyles.header} tw:static` }}
      closeButtonProps={{ "aria-label": "Close details" }}
    >
      {children}
    </Drawer>
  );
}
