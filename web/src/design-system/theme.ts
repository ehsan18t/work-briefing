import {
  ActionIcon,
  Autocomplete,
  Button,
  Checkbox,
  CloseButton,
  Combobox,
  type CSSVariablesResolver,
  createTheme,
  Drawer,
  defaultVariantColorsResolver,
  Input,
  InputWrapper,
  Menu,
  Modal,
  MultiSelect,
  PasswordInput,
  Pill,
  Popover,
  Radio,
  SegmentedControl,
  Select,
  Switch,
  TagsInput,
} from "@mantine/core";
import { IconChevronDown } from "@tabler/icons-react";
import { createElement } from "react";
import checkbox from "./checkbox.module.css";
import styles from "./theme.module.css";
import { darkColors, lightColors, palette, primaryShade, sharedColors, tones } from "./tokens/colors";

const choice = { body: styles.row, label: styles.choice, labelWrapper: styles.choiceText };
const popup = { dropdown: styles.dropdown, option: styles.option, empty: styles.empty };
const multiple = { ...popup, pillsList: styles.pills, inputField: styles.search, wrapper: styles.multiple };
const picker = {
  comboboxProps: {
    floatingStrategy: "fixed" as const,
    transitionProps: { duration: 180, transition: "pop-top-left" as const },
  },
};
const select = {
  ...picker,
  checkIconPosition: "right" as const,
  rightSection: createElement(IconChevronDown, {
    size: 16,
    stroke: 1.8,
    className: styles.chevron,
    "aria-hidden": true,
  }),
};

export const theme = createTheme({
  colors: palette,
  primaryColor: "accent",
  primaryShade,
  variantColorResolver(input) {
    const colors = defaultVariantColorsResolver(input);
    if (input.variant === "filled") {
      const name = input.color ?? input.theme.primaryColor;
      if (name === input.theme.primaryColor) colors.color = "var(--wb-on-brand)";
      else if (Object.hasOwn(tones, name)) colors.color = "var(--wb-on-accent)";
    }
    return colors;
  },
  defaultRadius: "sm",
  radius: { sm: "0.5rem", md: "0.75rem" },
  fontFamily: "system-ui, sans-serif",
  fontSizes: { xs: "0.75rem", sm: "0.8125rem", md: "0.875rem", lg: "1rem", xl: "1.125rem" },
  lineHeights: { xs: "1.4", sm: "1.4", md: "1.43", lg: "1.4", xl: "1.3" },
  headings: {
    fontWeight: "600",
    sizes: {
      h1: { fontSize: "1.375rem", lineHeight: "1.25" },
      h2: { fontSize: "1.125rem", lineHeight: "1.3" },
      h3: { fontSize: "0.9375rem", lineHeight: "1.4" },
      h4: { fontSize: "0.875rem", lineHeight: "1.4" },
      h5: { fontSize: "0.8125rem", lineHeight: "1.4" },
      h6: { fontSize: "0.75rem", lineHeight: "1.4" },
    },
  },
  spacing: { xs: "0.375rem", sm: "0.625rem", md: "1rem", lg: "1.25rem", xl: "1.75rem" },
  respectReducedMotion: true,
  cursorType: "pointer",
  components: {
    Button: Button.extend({
      classNames: { root: styles.button, label: styles.buttonLabel, section: styles.buttonSection },
    }),
    ActionIcon: ActionIcon.extend({ classNames: { root: styles.target } }),
    CloseButton: CloseButton.extend({ classNames: { root: styles.target } }),
    Input: Input.extend({ classNames: { wrapper: styles.wrapper, input: styles.control, section: styles.icon } }),
    InputClearButton: Input.ClearButton.extend({ classNames: { root: styles.target } }),
    InputWrapper: InputWrapper.extend({ classNames: { label: styles.label } }),
    PasswordInput: PasswordInput.extend({
      defaultProps: { visibilityToggleFocusable: true },
      classNames: { visibilityToggle: styles.target },
    }),
    Checkbox: Checkbox.extend({
      defaultProps: { size: "xs", radius: 6 },
      classNames: { ...choice, root: checkbox.root, inner: checkbox.inner, input: checkbox.input, icon: checkbox.icon },
    }),
    Radio: Radio.extend({
      defaultProps: { size: "xs" },
      classNames: { ...choice, radio: styles.radio, icon: styles.check },
    }),
    SegmentedControl: SegmentedControl.extend({
      classNames: { root: styles.segments, control: styles.segmentControl, label: styles.segment },
    }),
    Switch: Switch.extend({
      defaultProps: { withThumbIndicator: false },
      classNames: { ...choice, track: styles.track, thumb: styles.thumb },
    }),
    Combobox: Combobox.extend({ classNames: popup }),
    Select: Select.extend({ defaultProps: select, classNames: popup }),
    MultiSelect: MultiSelect.extend({
      defaultProps: {
        ...select,
        searchable: true,
        openOnFocus: false,
        selectFirstOptionOnChange: true,
        selectFirstOptionOnDropdownOpen: true,
        nothingFoundMessage: "No matches found",
      },
      classNames: multiple,
    }),
    TagsInput: TagsInput.extend({ defaultProps: picker, classNames: multiple }),
    Autocomplete: Autocomplete.extend({ defaultProps: picker, classNames: popup }),
    Pill: Pill.extend({ classNames: { root: styles.tag, label: styles.tagLabel, remove: styles.remove } }),
    Menu: Menu.extend({ classNames: { dropdown: styles.dropdown, item: styles.option } }),
    Popover: Popover.extend({ defaultProps: { transitionProps: { duration: 180 } } }),
    Modal: Modal.extend({ defaultProps: { transitionProps: { duration: 220 } } }),
    Drawer: Drawer.extend({ defaultProps: { transitionProps: { duration: 260 } } }),
  },
});

const roles: Record<string, string> = {
  ...sharedColors,
  "--mantine-color-accent-filled": "var(--wb-brand)",
  "--mantine-color-accent-filled-hover": "var(--wb-brand-hover)",
  "--mantine-primary-color-contrast": "var(--wb-on-brand)",
  "--mantine-color-accent-light": "var(--wb-tint)",
  "--mantine-color-accent-light-color": "var(--wb-accent)",
  "--mantine-color-accent-light-hover": "var(--wb-tint-hover)",
  "--mantine-color-accent-outline": "var(--wb-accent)",
  "--mantine-color-accent-text": "var(--wb-accent)",
  "--mantine-color-body": "var(--wb-canvas)",
  "--mantine-color-default": "var(--wb-surface)",
  "--mantine-color-default-color": "var(--wb-text)",
  "--mantine-color-default-hover": "var(--wb-tint)",
  "--mantine-color-default-border": "var(--wb-edge)",
  "--mantine-color-text": "var(--wb-text)",
  "--mantine-color-dimmed": "var(--wb-muted)",
  "--mantine-color-placeholder": "var(--wb-muted)",
  "--mantine-color-disabled": "var(--wb-disabled)",
  "--mantine-color-disabled-color": "var(--wb-muted)",
  "--mantine-color-error": "var(--wb-danger)",
  "--mantine-color-success": "var(--wb-success)",
  "--mantine-color-anchor": "var(--wb-accent)",
};

// A semantic tone has one ink color per mode. Derive its quieter backgrounds from that ink.
for (const name of Object.keys(tones)) {
  const prefix = `--mantine-color-${name}`;
  const ink = `var(${prefix}-filled)`;
  roles[`${prefix}-light`] = `color-mix(in srgb, ${ink} 9%, var(--wb-surface))`;
  roles[`${prefix}-light-hover`] = `color-mix(in srgb, ${ink} 15%, var(--wb-surface))`;
  roles[`${prefix}-filled-hover`] = `color-mix(in srgb, ${ink} 90%, var(--wb-text))`;
}

export const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {
    "--wb-measure": "60rem",
    "--wb-press": "90ms",
    "--wb-hover": "140ms",
    "--wb-toggle": "160ms",
    "--wb-ease": "ease-out",
    "--wb-ring": "2px solid var(--wb-focus)",
    "--wb-offset": "2px",
    "--wb-gutter": "max(var(--mantine-spacing-md), env(safe-area-inset-left), env(safe-area-inset-right))",
    "--wb-bottom": "max(var(--mantine-spacing-md), env(safe-area-inset-bottom))",
  },
  light: { ...lightColors, ...roles },
  dark: { ...darkColors, ...roles },
});
