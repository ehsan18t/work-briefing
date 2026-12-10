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
  Drawer,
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
  "#eff8f3",
  "#e0f0e7",
  "#c4e3d1",
  "#9bd0b5",
  "#76b895",
  "#50a37c",
  "#307b57",
  "#256548",
  "#1e513c",
  "#173d2e",
];

const dark: MantineColorsTuple = [
  "#edf4ef",
  "#c4d0c8",
  "#9baea1",
  "#71867a",
  "#394a40",
  "#293931",
  "#202c26",
  "#18231d",
  "#131b17",
  "#0e1511",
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
  primaryShade: { light: 7, dark: 4 },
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
    Drawer: Drawer.extend({
      defaultProps: {
        overlayProps: { backgroundOpacity: 0.4, blur: 3 },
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
    "--mantine-color-body": "#f5f7f4",
    "--mantine-color-text": "#182922",
    "--mantine-color-dimmed": "#54655d",
    "--mantine-color-default": "#ffffff",
    "--mantine-color-default-hover": "#eef3ee",
    "--mantine-color-default-border": "#dce5dd",
    "--mantine-color-yellow-light-color": "#795700",
    "--mantine-color-orange-light-color": "#913d0d",
    "--wb-canvas": "#f5f7f4",
    "--wb-surface": "#ffffff",
    "--wb-surface-subtle": "#eff3ee",
    "--wb-surface-hover": "#f7faf7",
    "--wb-header-bg": "rgba(255, 255, 255, 0.92)",
    "--wb-sidebar-bg": "#fcfdfa",
    "--wb-border": "#e0e7df",
    "--wb-border-strong": "#ccd8cd",
    "--wb-text-muted": "#54655d",
    "--wb-text-subtle": "#65776e",
    "--wb-accent": "#256548",
    "--wb-accent-soft": "#e6f2e9",
    "--wb-accent-border": "#cce4d3",
    "--wb-warm-soft": "#fff0e9",
    "--wb-warm-ink": "#a34136",
    "--wb-violet-soft": "#f1edfa",
    "--wb-violet-ink": "#66539c",
    "--wb-row-shadow": "0 1px 2px rgba(19, 50, 34, 0.035)",
    "--wb-code-bg": "#eff3ef",
  },
  dark: {
    "--mantine-color-body": "#121a16",
    "--mantine-color-text": "#eaf2ec",
    "--mantine-color-dimmed": "#adbbb2",
    "--mantine-color-default": "#1e2a23",
    "--mantine-color-default-hover": "#2a3930",
    "--mantine-color-default-border": "#35483c",
    "--mantine-color-yellow-light-color": "#f5ce75",
    "--mantine-color-orange-light-color": "#fab382",
    "--wb-canvas": "#121a16",
    "--wb-surface": "#1a261f",
    "--wb-surface-subtle": "#223129",
    "--wb-surface-hover": "#213028",
    "--wb-header-bg": "rgba(24, 35, 29, 0.94)",
    "--wb-sidebar-bg": "#17221c",
    "--wb-border": "#2d3d34",
    "--wb-border-strong": "#42564a",
    "--wb-text-muted": "#adbbb2",
    "--wb-text-subtle": "#9bada1",
    "--wb-accent": "#9bd0b5",
    "--wb-accent-soft": "#283e32",
    "--wb-accent-border": "#3a5a47",
    "--wb-warm-soft": "#432c2a",
    "--wb-warm-ink": "#ffb5a9",
    "--wb-violet-soft": "#342e46",
    "--wb-violet-ink": "#cdb9fa",
    "--wb-row-shadow": "0 1px 2px rgba(0, 0, 0, 0.13)",
    "--wb-code-bg": "#131e18",
  },
});
