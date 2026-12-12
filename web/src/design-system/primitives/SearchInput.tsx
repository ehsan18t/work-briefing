import { CloseButton, TextInput } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import { useSearchInput } from "./hooks/useSearchInput";
import type { SearchInputProps } from "./types/SearchInput";

export function SearchInput(props: SearchInputProps) {
  const input = useSearchInput(props);
  return (
    <TextInput
      {...props}
      type="search"
      ref={input.ref}
      onChange={input.update}
      leftSectionPointerEvents="none"
      leftSection={<IconSearch size={16} stroke={1.8} aria-hidden />}
      rightSection={
        props.value && !props.disabled && !props.readOnly ? (
          <CloseButton aria-label="Clear search" onClick={input.clear} />
        ) : null
      }
    />
  );
}
