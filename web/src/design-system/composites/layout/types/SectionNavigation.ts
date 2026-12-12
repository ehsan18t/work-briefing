import type { ReactNode } from "react";

export interface SectionNavigationProps {
  label: string;
  sections: { label: string; value: string; icon?: ReactNode; badge?: ReactNode }[];
}
