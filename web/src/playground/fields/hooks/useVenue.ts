import { useDebouncedValue } from "@mantine/hooks";
import { useRef, useState } from "react";
import type { PreviewState } from "../../types/PreviewState";
import { longVenue, venues } from "../constants/workshop";

export function useVenue(state: PreviewState) {
  const ref = useRef<HTMLInputElement>(null);
  const [venue, setVenue] = useState<string | null>(
    state === "long" ? longVenue : ["empty", "error", "loading"].includes(state) ? null : "North hall",
  );
  const [search, setSearch] = useState(venue ?? "");
  const [settled] = useDebouncedValue(search, 350);
  const loading = state === "loading" || (search !== settled && search !== venue && search !== "");
  function focusVenue() {
    ref.current?.focus();
  }
  return {
    ref,
    value: venue,
    onChange: setVenue,
    onClear: focusVenue,
    searchValue: search,
    onSearchChange: setSearch,
    data: loading ? [] : venues,
    loading,
    nothingFoundMessage: loading ? "Looking up venues…" : "No matching venues",
    error: state === "error" && !venue ? "Choose an available venue." : null,
    success: state === "success" && venue ? "Venue selected." : null,
  };
}
