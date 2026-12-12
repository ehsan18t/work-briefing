import { useMergedRef } from "@mantine/hooks";
import { type ChangeEvent, useRef } from "react";
import type { SearchInputProps } from "../types/SearchInput";

export function useSearchInput({ ref, onChange }: SearchInputProps) {
  const input = useRef<HTMLInputElement>(null);
  const merged = useMergedRef(input, ref);
  function clear() {
    onChange("");
    input.current?.focus();
  }
  function update(event: ChangeEvent<HTMLInputElement>) {
    onChange(event.currentTarget.value);
  }
  return { ref: merged, update, clear };
}
