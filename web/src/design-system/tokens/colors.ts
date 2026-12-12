import type { MantineColorsTuple } from "@mantine/core";

export const lagoon: MantineColorsTuple = [
  "#e8fcf7",
  "#cdf6ec",
  "#99ebdc",
  "#64decb",
  "#25bba5",
  "#0b9c8b",
  "#008376",
  "#00695e",
  "#00574e",
  "#003f39",
];

export const light = {
  "--wb-canvas": "#f5f7f8",
  "--wb-surface": "#ffffff",
  "--wb-text": "#17282e",
  "--wb-muted": "#50636d",
  "--wb-edge": "#7c8c94",
  "--wb-rule": "#dce2e5",
  "--wb-disabled": "#e8edef",
  "--wb-on-accent": "#ffffff",
  "--wb-focus": "#1763c5",
  "--wb-success": "#176d46",
  "--wb-warning": "#816000",
  "--wb-danger": "#b22b30",
};

export const dark: typeof light = {
  "--wb-canvas": "#101619",
  "--wb-surface": "#182125",
  "--wb-text": "#eff6f8",
  "--wb-muted": "#aabbc3",
  "--wb-edge": "#758a94",
  "--wb-rule": "#334247",
  "--wb-disabled": "#2c383d",
  "--wb-on-accent": "#082b27",
  "--wb-focus": "#80bcff",
  "--wb-success": "#7bdcab",
  "--wb-warning": "#ffd48b",
  "--wb-danger": "#ff999e",
};
