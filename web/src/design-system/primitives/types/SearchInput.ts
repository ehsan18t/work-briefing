import type { TextInputProps } from "@mantine/core";
import type { Ref } from "react";

export interface SearchInputProps extends Omit<TextInputProps, "onChange"> {
  ref?: Ref<HTMLInputElement>;
  value: string;
  onChange: (value: string) => void;
}
