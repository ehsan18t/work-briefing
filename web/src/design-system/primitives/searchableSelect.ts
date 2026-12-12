// Opening on a single paste must not restore the previous (now filtered-out) option.
export const searchableSelect = {
  searchable: true,
  openOnFocus: false,
  selectFirstOptionOnChange: true,
  selectFirstOptionOnDropdownOpen: true,
} as const;
