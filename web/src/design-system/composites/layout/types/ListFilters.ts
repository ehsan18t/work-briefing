import type { ReactNode } from "react";

export interface ListFiltersProps {
  title: string;
  summary: string;
  active: number;
  onReset: () => void;
  focusSearch?: boolean;
  children: ReactNode;
}
