import type { ReactNode } from "react";
export interface TaskPanelProps {
  id: string | undefined;
  editing?: boolean;
  children: ReactNode;
  onClose: () => void;
}
