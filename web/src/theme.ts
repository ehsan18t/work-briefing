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
  NavLink,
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
  "#eff4ff",
  "#dce7fe",
  "#bbd1fe",
  "#8fb4fd",
  "#6090fa",
  "#3b6ef6",
  "#2957e5",
  "#2145c8",
  "#1e3aa1",
  "#1c3480",
];

const dark: MantineColorsTuple = [
  "#edeff4",
  "#c5cbd8",
  "#969fb3",
  "#6d768a",
  "#353c4c",
  "#252a36",
  "#1b1f2a",
  "#13161f",
  "#0e1117",
  "#090b10",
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
  primaryShade: { light: 6, dark: 5 },
  defaultRadius: "md",
  autoContrast: true,
  fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
  fontFamilyMonospace: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  headings: {
    fontFamily: '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif',
    fontWeight: "600",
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
          fontWeight: 500,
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
    NavLink: NavLink.extend({
      styles: {
        root: {
          borderRadius: "var(--mantine-radius-md)",
          fontWeight: 500,
          transition: "background-color 140ms ease, color 140ms ease",
        },
      },
    }),
  },
});

export const cssVariablesResolver: CSSVariablesResolver = () => ({
  variables: {
    "--wb-font-mono": '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  },
  light: {
    "--mantine-color-body": "#f7f8fa",
    "--mantine-color-text": "#121620",
    "--mantine-color-dimmed": "#5f687a",
    "--mantine-color-default": "#ffffff",
    "--mantine-color-default-hover": "#f1f3f7",
    "--mantine-color-default-border": "#e4e7ee",
    "--wb-canvas": "#f7f8fa",
    "--wb-surface": "#ffffff",
    "--wb-surface-subtle": "#f3f5f8",
    "--wb-surface-hover": "#f7f9fc",
    "--wb-header-bg": "rgba(255, 255, 255, 0.86)",
    "--wb-sidebar-bg": "#ffffff",
    "--wb-border": "#e5e8ef",
    "--wb-border-strong": "#cfd6e3",
    "--wb-text-muted": "#667085",
    "--wb-text-subtle": "#8791a3",
    "--wb-accent-soft": "rgba(41, 87, 229, 0.08)",
    "--wb-accent-border": "rgba(41, 87, 229, 0.22)",
    "--wb-row-shadow": "0 1px 2px rgba(16, 24, 40, 0.03)",
    "--wb-row-shadow-hover": "0 2px 8px rgba(16, 24, 40, 0.06)",
    "--wb-code-bg": "#f3f5f9",
  },
  dark: {
    "--mantine-color-body": "#0b0d12",
    "--mantine-color-text": "#edf0f5",
    "--mantine-color-dimmed": "#8e97aa",
    "--mantine-color-default": "#151922",
    "--mantine-color-default-hover": "#1d222e",
    "--mantine-color-default-border": "#242a38",
    "--wb-canvas": "#0b0d12",
    "--wb-surface": "#12161f",
    "--wb-surface-subtle": "#171c27",
    "--wb-surface-hover": "#191e2b",
    "--wb-header-bg": "rgba(14, 17, 24, 0.84)",
    "--wb-sidebar-bg": "#0e1118",
    "--wb-border": "rgba(255, 255, 255, 0.075)",
    "--wb-border-strong": "rgba(255, 255, 255, 0.14)",
    "--wb-text-muted": "#919ab0",
    "--wb-text-subtle": "#687287",
    "--wb-accent-soft": "rgba(59, 110, 246, 0.14)",
    "--wb-accent-border": "rgba(96, 144, 250, 0.28)",
    "--wb-row-shadow": "0 1px 2px rgba(0, 0, 0, 0.24)",
    "--wb-row-shadow-hover": "0 4px 14px rgba(0, 0, 0, 0.36)",
    "--wb-code-bg": "#0e1118",
  },
});
