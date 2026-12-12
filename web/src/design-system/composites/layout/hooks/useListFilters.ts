import { useMatches } from "@mantine/core";
import { useDisclosure } from "@mantine/hooks";
import { useEffect } from "react";

export function useListFilters(focusSearch = false) {
  const compact = useMatches({ base: true, sm: false }, { getInitialValueInEffect: false });
  const [opened, { open, close }] = useDisclosure();
  useEffect(() => {
    if (!compact) close();
    else if (focusSearch) open();
  }, [compact, focusSearch, open, close]);
  return { compact, opened, open, close };
}
