// Standalone personal notes and ongoing lists (P-001, P-002, ...).
// Stored outside the runner's ENGINE_TABLES so website and MCP writes never conflict with syncs.

import { addChecklistItems, appendText, checklistSummary, toggleChecklistItems } from "../../shared/checklist.ts";
import type { PersonalNoteView } from "../../shared/types.ts";
import { type Db, DbError, num, type Row, str } from "./db.ts";
import { HttpError } from "./http.ts";
import { now } from "./users.ts";

export function noteView(row: Row): PersonalNoteView {
  const body = str(row.body);
  return {
    id: str(row.id),
    title: str(row.title),
    body,
    pinned: num(row.pinned) === 1,
    revision: num(row.revision) || 1,
    checklist: checklistSummary(body),
    created_at: str(row.created_at),
    updated_at: str(row.updated_at),
  };
}

function checkText(v: unknown, field: string, max: number, required = false): string {
  if (typeof v !== "string") throw new HttpError(422, "invalid", `${field} must be text.`);
  const value = field === "body" || field === "append_body" ? v.trim() : v.replace(/\s+/g, " ").trim();
  if (required && !value) throw new HttpError(422, "invalid", `${field} cannot be empty.`);
  if (value.length > max) throw new HttpError(422, "invalid", `${field} is longer than ${max} characters.`);
  return value;
}

function checkStringList(v: unknown, field: string): string[] {
  if (!Array.isArray(v)) throw new HttpError(422, "invalid", `${field} must be a list of strings.`);
  return v.map((x) => {
    if (typeof x !== "string") throw new HttpError(422, "invalid", `${field} entries must be text.`);
    return x.trim();
  });
}

function checkToggles(v: unknown): { item: number | string; checked?: boolean }[] {
  if (!Array.isArray(v)) throw new HttpError(422, "invalid", "toggle_items must be a list.");
  return v.map((entry) => {
    if (!entry || typeof entry !== "object") throw new HttpError(422, "invalid", "Invalid toggle entry.");
    const rec = entry as Record<string, unknown>;
    const item = rec.item;
    if (typeof item !== "number" && typeof item !== "string")
      throw new HttpError(422, "invalid", "Each toggle entry needs an item index or text.");
    const checked = rec.checked;
    if (checked !== undefined && typeof checked !== "boolean")
      throw new HttpError(422, "invalid", "checked must be true or false.");
    return checked === undefined ? { item } : { item, checked };
  });
}

export async function listPersonalNotes(
  ws: Db,
  opts?: { q?: string; pinnedOnly?: boolean; limit?: number },
): Promise<PersonalNoteView[]> {
  const limit = Math.min(Math.max(Math.trunc(opts?.limit ?? 100) || 1, 1), 200);
  const q = (opts?.q ?? "").trim().toLowerCase();
  const scope = opts?.pinnedOnly ? "WHERE pinned = 1" : "";
  const order = "ORDER BY pinned DESC, updated_at DESC, id DESC";
  if (!q) {
    const rows = await ws.all(`SELECT * FROM personal_notes ${scope} ${order} LIMIT ?`, [limit]);
    return rows.map(noteView);
  }

  // A literal note ID takes priority over newer notes that merely mention it.
  const matches: PersonalNoteView[] = [];
  let exactId: string | undefined;
  if (/^p-\d+$/.test(q)) {
    const exact = await ws.one(
      `SELECT * FROM personal_notes WHERE id = ? ${opts?.pinnedOnly ? "AND pinned = 1" : ""}`,
      [q.toUpperCase()],
    );
    if (exact) {
      exactId = str(exact.id);
      matches.push(noteView(exact));
      if (matches.length === limit) return matches;
    }
  }

  // Keep JS Unicode matching. Sparse searches can visit all eligible notes, but
  // each read is bounded and only matches consume space in the result window.
  const words = q.split(/\s+/);
  const pageSize = 100;
  const after = `${scope ? "AND" : "WHERE"} (pinned, updated_at, id) < (?, ?, ?)`;
  let cursor: Row | undefined;
  while (true) {
    const rows: Row[] = await ws.all(
      `SELECT * FROM personal_notes ${scope} ${cursor ? after : ""} ${order} LIMIT ?`,
      cursor ? [num(cursor.pinned), str(cursor.updated_at), str(cursor.id), pageSize] : [pageSize],
    );
    for (const row of rows) {
      if (str(row.id) === exactId) continue;
      const hay = `${str(row.id)} ${str(row.title)} ${str(row.body)}`.toLowerCase();
      if (words.every((word) => hay.includes(word))) {
        matches.push(noteView(row));
        if (matches.length === limit) return matches;
      }
    }
    if (rows.length < pageSize) return matches;
    cursor = rows[rows.length - 1];
  }
}

export async function getPersonalNote(ws: Db, id: string): Promise<PersonalNoteView> {
  const row = await ws.one("SELECT * FROM personal_notes WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "not_found", `Personal note ${id} was not found.`);
  return noteView(row);
}

export type AddPersonalNoteInput = {
  title: unknown;
  body?: unknown;
  items?: unknown;
  pinned?: unknown;
};

export async function addPersonalNote(ws: Db, input: AddPersonalNoteInput): Promise<PersonalNoteView> {
  const title = checkText(input.title, "title", 200, true);
  let body = input.body === undefined ? "" : checkText(input.body, "body", 8000);
  if (input.items !== undefined) {
    body = addChecklistItems(body, checkStringList(input.items, "items"));
  }
  if (body.length > 8000) throw new HttpError(422, "invalid", "body is longer than 8000 characters.");
  if (input.pinned !== undefined && typeof input.pinned !== "boolean") {
    throw new HttpError(422, "invalid", "pinned must be true or false.");
  }
  const pinned = input.pinned === true ? 1 : 0;

  for (let attempt = 0; attempt < 4; attempt++) {
    const seqRow = await ws.one(
      `SELECT MAX(n) AS seq FROM (
         SELECT COALESCE(MAX(CAST(substr(id, 3) AS INTEGER)), 0) + 1 AS n FROM personal_notes WHERE id LIKE 'P-%'
         UNION ALL
         SELECT COALESCE(CAST(value AS INTEGER), 1) AS n FROM sync_state WHERE key = 'next_personal_note_seq'
       )`,
    );
    const seq = Math.max(num(seqRow?.seq) || 1, 1);
    const id = `P-${String(seq).padStart(3, "0")}`;
    const at = now();
    try {
      const res = await ws.tx(
        [
          {
            sql: `INSERT INTO sync_state (key, value) VALUES ('next_personal_note_seq', ?)
                  ON CONFLICT(key) DO UPDATE SET value = CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`,
            args: [String(seq + 1)],
          },
          {
            sql: `INSERT INTO personal_notes (id, title, body, pinned, revision, created_at, updated_at)
                  VALUES (?, ?, ?, ?, 1, ?, ?)`,
            args: [id, title, body, pinned, at, at],
          },
          { sql: "SELECT * FROM personal_notes WHERE id = ?", args: [id] },
        ],
        { sql: "NOT EXISTS (SELECT 1 FROM personal_notes WHERE id = ?)", args: [id] },
      );
      const row = res[2]?.[0];
      if (!row) throw new HttpError(500, "internal", "The note could not be read back.");
      return noteView(row);
    } catch (err) {
      if (err instanceof DbError && err.guard) continue;
      throw err;
    }
  }
  throw new HttpError(503, "busy", "Could not allocate a note ID. Try again.");
}

export type EditPersonalNoteInput = {
  revision?: unknown;
  title?: unknown;
  body?: unknown;
  append_body?: unknown;
  add_items?: unknown;
  toggle_items?: unknown;
  pinned?: unknown;
};

export async function editPersonalNote(ws: Db, id: string, input: EditPersonalNoteInput): Promise<PersonalNoteView> {
  const row = await ws.one("SELECT * FROM personal_notes WHERE id = ?", [id]);
  if (!row) throw new HttpError(404, "not_found", `Personal note ${id} was not found.`);
  const currentRev = num(row.revision) || 1;
  if (input.revision !== undefined) {
    if (typeof input.revision !== "number" || !Number.isInteger(input.revision))
      throw new HttpError(422, "invalid", "revision must be an integer.");
    if (input.revision !== currentRev) {
      throw new HttpError(409, "conflict", "This note changed since you read it. Here are the latest values.", {
        note: noteView(row),
      });
    }
  }

  let nextTitle = str(row.title);
  let nextBody = str(row.body);
  let nextPinned = num(row.pinned);
  let touched = false;

  if (input.title !== undefined) {
    nextTitle = checkText(input.title, "title", 200, true);
    touched = true;
  }
  if (input.body !== undefined) {
    nextBody = checkText(input.body, "body", 8000);
    touched = true;
  }
  if (input.append_body !== undefined) {
    nextBody = appendText(nextBody, checkText(input.append_body, "append_body", 4000));
    touched = true;
  }
  if (input.add_items !== undefined) {
    nextBody = addChecklistItems(nextBody, checkStringList(input.add_items, "add_items"));
    touched = true;
  }
  if (input.toggle_items !== undefined) {
    const res = toggleChecklistItems(nextBody, checkToggles(input.toggle_items));
    nextBody = res.body;
    touched = true;
  }
  if (input.pinned !== undefined) {
    if (typeof input.pinned !== "boolean") throw new HttpError(422, "invalid", "pinned must be true or false.");
    nextPinned = input.pinned ? 1 : 0;
    touched = true;
  }
  if (!touched) {
    throw new HttpError(
      422,
      "invalid",
      "Nothing to change: send title, body, append_body, add_items, toggle_items, or pinned.",
    );
  }
  if (nextBody.length > 8000) throw new HttpError(422, "invalid", "body is longer than 8000 characters.");

  const at = now();
  try {
    const res = await ws.tx(
      [
        {
          sql: `UPDATE personal_notes SET title = ?, body = ?, pinned = ?, revision = revision + 1, updated_at = ?
                WHERE id = ?`,
          args: [nextTitle, nextBody, nextPinned, at, id],
        },
        { sql: "SELECT * FROM personal_notes WHERE id = ?", args: [id] },
      ],
      { sql: "(SELECT revision FROM personal_notes WHERE id = ?) = ?", args: [id, currentRev] },
    );
    const updated = res[1]?.[0];
    if (!updated) throw new HttpError(404, "not_found", `Personal note ${id} was not found.`);
    return noteView(updated);
  } catch (err) {
    if (err instanceof DbError && err.guard) {
      const latest = await getPersonalNote(ws, id);
      throw new HttpError(409, "conflict", "This note changed since you read it. Here are the latest values.", {
        note: latest,
      });
    }
    throw err;
  }
}

export async function deletePersonalNote(ws: Db, id: string): Promise<void> {
  const res = await ws.tx([{ sql: "DELETE FROM personal_notes WHERE id = ? RETURNING id", args: [id] }]);
  if (!res[0]?.length) throw new HttpError(404, "not_found", `Personal note ${id} was not found.`);
}
