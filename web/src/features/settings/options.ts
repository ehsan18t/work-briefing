import type { Option } from "../../../../shared/types";

export function jiraHost(url: string): string {
  try {
    const u = new URL(url.trim());
    return u.protocol === "https:" ? u.host.toLowerCase() : "";
  } catch {
    return "";
  }
}

export function values(list: string[], options: Option[] | undefined): { value: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const o of options ?? []) seen.set(o.value, o.label || o.value);
  for (const v of list) if (!seen.has(v)) seen.set(v, v);
  return [...seen].map(([value, label]) => ({ value, label }));
}

export function repoValues(list: string[], options: Option[] | undefined): { value: string; label: string }[] {
  const seen = new Set<string>();
  for (const o of options ?? []) seen.add(o.value);
  for (const v of list) seen.add(v);
  return [...seen].map((value) => ({ value, label: value }));
}
