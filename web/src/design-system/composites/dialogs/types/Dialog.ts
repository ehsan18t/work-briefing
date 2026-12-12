import type { ReactNode } from "react";

export interface DialogProps {
  opened: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
}

export interface ConfirmDialogProps extends DialogProps {
  onConfirm: () => void;
  confirmLabel: string;
}
