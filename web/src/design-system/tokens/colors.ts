import { colorsTuple, darken, lighten, type MantineColorsTuple } from "@mantine/core";

export const primaryShade = { light: 7, dark: 3 } as const;

const brand = "#4868cf";
const accent: MantineColorsTuple = [
  lighten(brand, 0.92),
  lighten(brand, 0.84),
  lighten(brand, 0.7),
  lighten(brand, 0.53),
  lighten(brand, 0.34),
  lighten(brand, 0.16),
  brand,
  darken(brand, 0.16),
  darken(brand, 0.3),
  darken(brand, 0.48),
];

// Mantine also reads gray and dark directly for built-in surfaces, borders and labels.
const gray: MantineColorsTuple = [
  "#f7f8fa",
  "#f1f3f5",
  "#e9ebf0",
  "#dee2e6",
  "#c9ced8",
  "#848b99",
  "#5b6271",
  "#495057",
  "#323846",
  "#1c202a",
];
const dark: MantineColorsTuple = [
  "#f1f2f5",
  "#c9cdd6",
  "#afb3be",
  "#808693",
  "#3a3d45",
  "#2e3036",
  "#25272d",
  "#1e1f23",
  "#141518",
  "#0c0d10",
];

const white = "#ffffff";
export const tones = {
  success: colorsTuple("var(--wb-success)"),
  warning: colorsTuple("var(--wb-warning)"),
  danger: colorsTuple("var(--wb-danger)"),
  neutral: colorsTuple("var(--wb-muted)"),
};

export const palette = { accent, gray, dark, ...tones };

export const lightColors = {
  "--wb-canvas": gray[0],
  "--wb-surface": white,
  "--wb-text": gray[9],
  "--wb-muted": gray[6],
  "--wb-edge": gray[5],
  "--wb-rule": "#19233b11",
  "--wb-disabled": gray[2],
  "--wb-accent": accent[primaryShade.light],
  "--wb-on-accent": white,
  "--wb-success": "#176d46",
  "--wb-warning": "#816000",
  "--wb-danger": "#b22b30",
};

export const darkColors: typeof lightColors = {
  "--wb-canvas": dark[8],
  "--wb-surface": dark[7],
  "--wb-text": dark[0],
  "--wb-muted": dark[2],
  "--wb-edge": dark[3],
  "--wb-rule": "#ffffff14",
  "--wb-disabled": dark[5],
  "--wb-accent": accent[primaryShade.dark],
  "--wb-on-accent": "#171a26",
  "--wb-success": "#7bdcab",
  "--wb-warning": "#ffd48b",
  "--wb-danger": "#ff999e",
};

export const sharedColors = {
  "--wb-brand": brand,
  "--wb-brand-hover": accent[7],
  "--wb-on-brand": white,
  "--wb-tint": "color-mix(in srgb, var(--wb-accent) 9%, var(--wb-surface))",
  "--wb-tint-hover": "color-mix(in srgb, var(--wb-accent) 15%, var(--wb-surface))",
  "--wb-tint-subtle": "color-mix(in srgb, var(--wb-accent) 5%, var(--wb-canvas))",
  "--wb-danger-subtle": "color-mix(in srgb, var(--wb-danger) 5%, var(--wb-surface))",
  "--wb-halo": "0 0 0 5px color-mix(in srgb, var(--wb-accent) 12%, transparent)",
  "--wb-well": "var(--wb-surface)",
  "--wb-focus": "var(--wb-accent)",
};
