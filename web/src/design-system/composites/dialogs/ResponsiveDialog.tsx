import { Modal, type ModalProps, useMatches } from "@mantine/core";
import { dialogStyles } from "./dialogStyles";

export function ResponsiveDialog({ closeButtonProps, ...props }: ModalProps) {
  const fullScreen = useMatches({ base: true, sm: false });

  return (
    <Modal
      {...props}
      fullScreen={fullScreen}
      radius="md"
      centered
      classNames={dialogStyles}
      closeButtonProps={{ "aria-label": "Close dialog", ...closeButtonProps }}
    />
  );
}
