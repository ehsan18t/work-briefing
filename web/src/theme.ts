import {
  Accordion,
  ActionIcon,
  Alert,
  Badge,
  Button,
  Checkbox,
  Chip,
  type CSSVariablesResolver,
  createTheme,
  Input,
  type MantineColorsTuple,
  Menu,
  Modal,
  MultiSelect,
  NumberInput,
  Paper,
  PasswordInput,
  SegmentedControl,
  Select,
  Table,
  Tabs,
  TagsInput,
  Textarea,
  TextInput,
  Tooltip,
} from "@mantine/core";

const brand: MantineColorsTuple = [
  "#f0f3ff",
  "#e5ebff",
  "#cbd6fb",
  "#a9bcff",
  "#859de9",
  "#647ddc",
  "#4863c2",
  "#3d55b0",
  "#30468d",
  "#263972",
];

const dark: MantineColorsTuple = [
  "#f1f2f5",
  "#d2d5dd",
  "#b3b8c4",
  "#8f95a2",
  "#626873",
  "#41454e",
  "#30333a",
  "#222429",
  "#191b20",
  "#131417",
];

const gray: MantineColorsTuple = [
  "#f7f8fa",
  "#f0f2f6",
  "#e4e7ee",
  "#d3d8e2",
  "#aeb7c6",
  "#848fa3",
  "#5d6678",
  "#3a4151",
  "#1e2330",
  "#10131a",
];

const teal: MantineColorsTuple = [
  "#ecfdf8",
  "#d1fae5",
  "#a7f3d0",
  "#6ee7b7",
  "#34d399",
  "#10b981",
  "#0d9488",
  "#0f766e",
  "#115e59",
  "#134e4a",
];

const red: MantineColorsTuple = [
  "#fff1f2",
  "#ffe4e6",
  "#fecdd3",
  "#fda4af",
  "#fb7185",
  "#f43f5e",
  "#e11d48",
  "#be123c",
  "#9f1239",
  "#881337",
];

const orange: MantineColorsTuple = [
  "#fff7ed",
  "#ffedd5",
  "#fed7aa",
  "#fdba74",
  "#fb923c",
  "#f97316",
  "#ea580c",
  "#c2410c",
  "#9a3412",
  "#7c2d12",
];

export const theme = createTheme({
  primaryColor: "brand",
  primaryShade: { light: 7, dark: 6 },
  defaultRadius: "md",
  autoContrast: true,
  fontFamily: '"DM Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  fontFamilyMonospace: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  headings: {
    fontFamily: '"DM Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    fontWeight: "700",
    sizes: {
      h1: { fontSize: "1.75rem", lineHeight: "1.25" },
      h2: { fontSize: "1.375rem", lineHeight: "1.3" },
      h3: { fontSize: "1.125rem", lineHeight: "1.35" },
      h4: { fontSize: "0.95rem", lineHeight: "1.4" },
      h5: { fontSize: "0.875rem", lineHeight: "1.4" },
    },
  },
  colors: {
    brand,
    dark,
    gray,
    teal,
    red,
    orange,
  },
  shadows: {
    xs: "0 1px 2px rgba(15, 23, 42, 0.04)",
    sm: "0 1px 3px rgba(15, 23, 42, 0.06), 0 1px 2px rgba(15, 23, 42, 0.04)",
    md: "0 4px 12px rgba(15, 23, 42, 0.08), 0 1px 3px rgba(15, 23, 42, 0.04)",
    lg: "0 12px 28px rgba(15, 23, 42, 0.12), 0 4px 10px rgba(15, 23, 42, 0.05)",
  },
  components: {
    Paper: Paper.extend({
      defaultProps: {
        radius: "md",
      },
    }),
    Button: Button.extend({
      defaultProps: {
        radius: "md",
      },
      styles: {
        root: {
          fontWeight: 650,
          transition: "background-color 140ms ease, border-color 140ms ease, color 140ms ease, transform 100ms ease",
        },
      },
    }),
    ActionIcon: ActionIcon.extend({
      defaultProps: {
        radius: "md",
      },
    }),
    Badge: Badge.extend({
      defaultProps: {
        radius: "sm",
      },
      styles: {
        root: {
          fontWeight: 500,
          textTransform: "none",
          letterSpacing: "0.005em",
        },
      },
    }),
    Checkbox: Checkbox.extend({
      defaultProps: {
        radius: "sm",
        size: "sm",
      },
      styles: {
        input: {
          cursor: "pointer",
          transition: "background-color 140ms ease, border-color 140ms ease",
        },
      },
    }),
    Chip: Chip.extend({
      defaultProps: {
        radius: "xl",
      },
    }),
    Input: Input.extend({
      defaultProps: {
        radius: "md",
      },
    }),
    TextInput: TextInput.extend({
      defaultProps: { radius: "md" },
    }),
    PasswordInput: PasswordInput.extend({
      defaultProps: { radius: "md" },
    }),
    Textarea: Textarea.extend({
      defaultProps: { radius: "md" },
    }),
    NumberInput: NumberInput.extend({
      defaultProps: { radius: "md" },
    }),
    Select: Select.extend({
      defaultProps: { radius: "md" },
    }),
    MultiSelect: MultiSelect.extend({
      defaultProps: { radius: "md" },
    }),
    TagsInput: TagsInput.extend({
      defaultProps: { radius: "md" },
    }),
    SegmentedControl: SegmentedControl.extend({
      defaultProps: {
        radius: "md",
      },
    }),
    Tabs: Tabs.extend({
      defaultProps: {
        radius: "md",
      },
    }),
    Accordion: Accordion.extend({
      defaultProps: {
        radius: "md",
      },
    }),
    Menu: Menu.extend({
      defaultProps: {
        radius: "md",
        shadow: "md",
      },
    }),
    Modal: Modal.extend({
      defaultProps: {
        radius: "lg",
        shadow: "lg",
        overlayProps: { backgroundOpacity: 0.45, blur: 4 },
      },
    }),
    Alert: Alert.extend({
      defaultProps: {
        radius: "md",
        variant: "light",
      },
    }),
    Table: Table.extend({
      defaultProps: {
        verticalSpacing: "sm",
        horizontalSpacing: "sm",
      },
    }),
    Tooltip: Tooltip.extend({
      defaultProps: {
        withArrow: true,
        openDelay: 350,
        radius: "sm",
      },
    }),
  },
});

export const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {
    "--wb-font-mono": '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  },
  light: {
    "--mantine-color-body": "#f6f7f9",
    "--mantine-color-text": "#20242d",
    "--mantine-color-dimmed": "#555e70",
    "--mantine-color-default": "#ffffff",
    "--mantine-color-default-hover": "#eff1f5",
    "--mantine-color-default-border": "#cbd0da",
    "--mantine-color-yellow-light-color": "#795700",
    "--mantine-color-orange-light-color": "#913d0d",
    "--wb-canvas": "#f6f7f9",
    "--wb-surface": "#ffffff",
    "--wb-surface-subtle": "#eef0f4",
    "--wb-surface-hover": "#f7f8fb",
    "--wb-header-bg": "rgba(255, 255, 255, 0.92)",
    "--wb-sidebar-bg": "#fcfcfd",
    "--wb-border": "#dfe2e9",
    "--wb-border-strong": "#cbd0da",
    "--wb-control-border": "#858d9c",
    "--wb-text-muted": "#555e70",
    "--wb-text-subtle": "#626b7b",
    "--wb-accent": "#3d55b0",
    "--wb-accent-soft": "#e8edfd",
    "--wb-accent-border": "#cbd6fb",
    "--wb-warm-soft": "#fff0e9",
    "--wb-warm-ink": "#a34136",
    "--wb-row-shadow": "0 1px 2px rgba(22, 28, 45, 0.04)",
    "--wb-code-bg": "#eef0f4",
  },
  dark: {
    "--mantine-color-body": "#151619",
    "--mantine-color-text": "#eff0f3",
    "--mantine-color-dimmed": "#b0b5bf",
    "--mantine-color-default": "#24262c",
    "--mantine-color-default-hover": "#30333a",
    "--mantine-color-default-border": "#4a505b",
    "--mantine-color-brand-light": "#2a324a",
    "--mantine-color-brand-light-hover": "#343f5e",
    "--mantine-color-brand-light-color": "#b4c3ff",
    "--mantine-color-brand-text": "#b4c3ff",
    "--mantine-color-yellow-light-color": "#f5ce75",
    "--mantine-color-orange-light-color": "#fab382",
    "--wb-canvas": "#151619",
    "--wb-surface": "#1d1f24",
    "--wb-surface-subtle": "#26282e",
    "--wb-surface-hover": "#25272d",
    "--wb-header-bg": "rgba(27, 29, 33, 0.97)",
    "--wb-sidebar-bg": "#191b1f",
    "--wb-border": "#35383f",
    "--wb-border-strong": "#4a505b",
    "--wb-control-border": "#6c7380",
    "--wb-text-muted": "#b0b5bf",
    "--wb-text-subtle": "#9da4b1",
    "--wb-accent": "#b4c3ff",
    "--wb-accent-soft": "#2b344d",
    "--wb-accent-border": "#424f73",
    "--wb-warm-soft": "#422c30",
    "--wb-warm-ink": "#ffb2b6",
    "--wb-row-shadow": "0 1px 2px rgba(0, 0, 0, 0.13)",
    "--wb-code-bg": "#17191f",
  },
});
