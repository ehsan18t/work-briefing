export const entries = [
  { id: "notes", title: "Decisions", detail: "Keep the launch window open until Friday." },
  { id: "next", title: "Next steps", detail: "Review the mobile layouts." },
  { id: "links", title: "References", detail: "Include the accessibility notes." },
] as const;

export const all = entries.map(({ id }) => id);
export const suggested = ["notes", "next"];
