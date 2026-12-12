import type { Me } from "../../../../shared/types";

export interface AccountProps {
  user: Me["user"];
  logout: () => void;
}

export interface NavigationProps extends AccountProps {
  workOnly: boolean;
  openSearch: () => void;
  toggleScope: () => void;
}
