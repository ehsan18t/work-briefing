// Markdown checklist parsing and safe mutation helpers shared by Worker, MCP, and Web UI.

export type ChecklistItem = {
  index: number;
  lineIndex: number;
  checked: boolean;
  text: string;
};

export type ChecklistSummary = {
  done: number;
  total: number;
};

const CHECK_LINE = /^(\s*[-*]\s+\[)([ xX])(\]\s+)(.+?)\s*$/;

export function parseChecklist(body: string): ChecklistItem[] {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  const items: ChecklistItem[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const m = CHECK_LINE.exec(lines[lineIndex] ?? "");
    if (!m) continue;
    items.push({
      index: items.length,
      lineIndex,
      checked: (m[2] ?? "").toLowerCase() === "x",
      text: (m[4] ?? "").trim(),
    });
  }
  return items;
}

export function checklistSummary(body: string): ChecklistSummary {
  const items = parseChecklist(body);
  let done = 0;
  for (const item of items) if (item.checked) done++;
  return { done, total: items.length };
}

export function addChecklistItems(body: string, rawItems: string[]): string {
  const cleaned = rawItems.map((s) => s.trim().replace(/^[-*]\s+\[[ xX]\]\s+/, "")).filter(Boolean);
  if (!cleaned.length) return body;
  const existing = new Set(parseChecklist(body).map((i) => i.text.toLowerCase()));
  const toAdd: string[] = [];
  for (const item of cleaned) {
    const key = item.toLowerCase();
    if (existing.has(key)) continue;
    existing.add(key);
    toAdd.push(item);
  }
  if (!toAdd.length) return body;
  const block = toAdd.map((item) => `- [ ] ${item}`).join("\n");
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n${block}` : block;
}

export function toggleChecklistItems(
  body: string,
  toggles: { item: number | string; checked?: boolean }[],
): { body: string; changed: number } {
  if (!toggles.length || !body) return { body, changed: 0 };
  const lines = body.split(/\r?\n/);
  const items = parseChecklist(body);
  let changed = 0;

  for (const t of toggles) {
    let target: ChecklistItem | undefined;
    if (typeof t.item === "number" && Number.isInteger(t.item)) {
      target = items[t.item];
    } else if (typeof t.item === "string" && t.item.trim()) {
      const needle = t.item.trim().toLowerCase();
      target =
        items.find((i) => i.text.toLowerCase() === needle) ??
        items.find((i) => i.text.toLowerCase().includes(needle));
    }
    if (!target) continue;
    const line = lines[target.lineIndex] ?? "";
    const m = CHECK_LINE.exec(line);
    if (!m) continue;
    const nextChecked = t.checked === undefined ? !target.checked : t.checked;
    if (nextChecked === target.checked) continue;
    target.checked = nextChecked;
    lines[target.lineIndex] = `${m[1]}${nextChecked ? "x" : " "}${m[3]}${m[4]}`;
    changed++;
  }

  return { body: lines.join("\n"), changed };
}

export function resetChecklist(body: string): string {
  if (!body) return body;
  return body
    .split(/\r?\n/)
    .map((line) => {
      const m = CHECK_LINE.exec(line);
      return m ? `${m[1]} ${m[3]}${m[4]}` : line;
    })
    .join("\n");
}

export function appendText(body: string, extra: string): string {
  const clean = extra.trim();
  if (!clean) return body;
  const trimmed = body.trimEnd();
  return trimmed ? `${trimmed}\n${clean}` : clean;
}
