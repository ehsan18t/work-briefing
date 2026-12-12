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
  Select,
  Switch,
  TagsInput,
} from "@mantine/core";
import styles from "./theme.module.css";
import { dark, lagoon, light } from "./tokens/colors";

const choice = { body: styles.row, label: styles.choice, labelWrapper: styles.choiceText };
const popup = { dropdown: styles.dropdown, option: styles.option, empty: styles.empty };
const multiple = { ...popup, pillsList: styles.pills, inputField: styles.search, wrapper: styles.multiple };
const picker = { comboboxProps: { transitionProps: { duration: 180, transition: "pop-top-left" as const } } };
const mark = { iconColor: "var(--wb-on-accent)" };

export const theme = createTheme({
  colors: { lagoon },
  primaryColor: "lagoon",
  primaryShade: { light: 7, dark: 3 },
  variantColorResolver(input) {
    const colors = defaultVariantColorsResolver(input);
    if ((input.color === "lagoon" || input.color === "red") && input.variant === "filled")
      colors.color = "var(--wb-on-accent)";
    return colors;
  },
  defaultRadius: "sm",
  radius: { sm: "0.5rem", md: "0.75rem" },
  fontFamily: "system-ui, sans-serif",
  fontSizes: { xs: "0.8125rem", sm: "0.875rem", md: "1rem", lg: "1.125rem", xl: "1.25rem" },
  lineHeights: { xs: "1.4", sm: "1.43", md: "1.5", lg: "1.4", xl: "1.3" },
  headings: {
    fontWeight: "600",
    sizes: {
      h1: { fontSize: "1.625rem", lineHeight: "1.25" },
      h2: { fontSize: "1.25rem", lineHeight: "1.3" },
      h3: { fontSize: "1.0625rem", lineHeight: "1.4" },
    },
  },
  spacing: { xs: "0.5rem", sm: "0.75rem", md: "1rem", lg: "1.5rem", xl: "2rem" },
  respectReducedMotion: true,
  cursorType: "pointer",
  components: {
    Button: Button.extend({ classNames: { root: styles.button, label: styles.buttonLabel } }),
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
      defaultProps: mark,
      classNames: { ...choice, input: styles.mark, icon: styles.check },
    }),
    Radio: Radio.extend({ defaultProps: mark, classNames: { ...choice, radio: styles.radio, icon: styles.check } }),
    Switch: Switch.extend({
      defaultProps: { withThumbIndicator: false },
      classNames: { ...choice, track: styles.track, thumb: styles.thumb },
    }),
    Combobox: Combobox.extend({ classNames: popup }),
    Select: Select.extend({ defaultProps: picker, classNames: popup }),
    MultiSelect: MultiSelect.extend({ defaultProps: picker, classNames: multiple }),
    TagsInput: TagsInput.extend({ defaultProps: picker, classNames: multiple }),
    Autocomplete: Autocomplete.extend({ defaultProps: picker, classNames: popup }),
    Pill: Pill.extend({ classNames: { root: styles.tag, label: styles.tagLabel, remove: styles.remove } }),
    Menu: Menu.extend({ classNames: { dropdown: styles.dropdown, item: styles.option } }),
    Popover: Popover.extend({ defaultProps: { transitionProps: { duration: 180 } } }),
    Modal: Modal.extend({ defaultProps: { transitionProps: { duration: 220 } } }),
    Drawer: Drawer.extend({ defaultProps: { transitionProps: { duration: 260 } } }),
  },
});

const roles = {
  "--wb-tint": "color-mix(in srgb, var(--wb-accent) 9%, var(--wb-surface))",
  "--wb-halo": "0 0 0 5px color-mix(in srgb, var(--wb-accent) 12%, transparent)",
  "--wb-well": "var(--wb-surface)",
  "--wb-accent": "var(--mantine-primary-color-filled)",
  "--mantine-primary-color-contrast": "var(--wb-on-accent)",
  "--mantine-color-body": "var(--wb-canvas)",
  "--mantine-color-default": "var(--wb-surface)",
  "--mantine-color-default-border": "var(--wb-edge)",
  "--mantine-color-text": "var(--wb-text)",
  "--mantine-color-dimmed": "var(--wb-muted)",
  "--mantine-color-placeholder": "var(--wb-muted)",
  "--mantine-color-disabled": "var(--wb-disabled)",
  "--mantine-color-disabled-color": "var(--wb-muted)",
  "--mantine-color-red-filled": "var(--wb-danger)",
  "--mantine-color-error": "var(--wb-danger)",
  "--mantine-color-success": "var(--wb-success)",
  "--mantine-color-anchor": "var(--wb-accent)",
};

export const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {
    "--wb-target": "2.75rem",
    "--wb-measure": "60rem",
    "--wb-press": "90ms",
    "--wb-hover": "140ms",
    "--wb-toggle": "160ms",
    "--wb-ease": "ease-out",
    "--wb-ring": "2px solid var(--wb-accent)",
    "--wb-offset": "2px",
    "--wb-gutter": "max(var(--mantine-spacing-md), env(safe-area-inset-left), env(safe-area-inset-right))",
    "--wb-bottom": "max(var(--mantine-spacing-md), env(safe-area-inset-bottom))",
  },
  light: { ...light, ...roles },
  dark: { ...dark, ...roles },
});
