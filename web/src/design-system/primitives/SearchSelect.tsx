import { Select, type SelectProps } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import { useSearchSelect } from "./hooks/useSearchSelect";

export function SearchSelect({ clearButtonProps, onClear, ...props }: SelectProps) {
  const input = useSearchSelect(onClear);
  const canClear = props.clearable && props.value != null && !props.disabled && !props.readOnly;
  const staticOptions = props.searchValue === undefined;
  return (
    <Select
      searchable
      openOnFocus={false}
      selectFirstOptionOnChange={staticOptions}
      selectFirstOptionOnDropdownOpen={staticOptions}
      placeholder="Search…"
      nothingFoundMessage="No matches found"
      leftSection={<IconSearch size={16} stroke={1.8} aria-hidden />}
      leftSectionPointerEvents="none"
      clearSectionMode={canClear ? "clear" : "rightSection"}
      clearButtonProps={{ "aria-label": "Clear selection", "aria-hidden": false, tabIndex: 0, ...clearButtonProps }}
      {...input}
      {...props}
    />
  );
}
