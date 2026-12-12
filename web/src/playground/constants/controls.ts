export const states = [
  { value: "default", label: "Default" },
  { value: "empty", label: "Empty" },
  { value: "long", label: "Long text" },
  { value: "error", label: "Error" },
  { value: "loading", label: "Loading" },
  { value: "success", label: "Success" },
  { value: "disabled", label: "Disabled" },
  { value: "readonly", label: "Read-only" },
] as const;

export const schemes = [
  { value: "auto", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

export const widths = [
  { value: "", label: "Fluid" },
  { value: "320", label: "320 px" },
  { value: "390", label: "390 px" },
  { value: "768", label: "768 px" },
  { value: "1440", label: "1440 px" },
];
