// Server-owned proof of completed bookkeeping. Ledger link columns are display metadata,
// not authority to update another record. There is intentionally no legacy backfill.
import { type Db, num, type Row, type Stmt, str } from "./db.ts";
import { HttpError } from "./http.ts";

const PARENT_COLUMN = {
  bill_payment: "bill_id",
  plan_payment: "planned_expense_id",
  iou_origin: "iou_id",
  iou_repayment: "iou_id",
} as const;

export type ParentOperation = keyof typeof PARENT_COLUMN;
export type DomainLink = { operation: ParentOperation | "savings_transfer"; target: string };
type Operation = DomainLink["operation"] | "split_root" | "split_share";

export function unverifiedEffect(id: string): HttpError {
  return new HttpError(
    409,
    "unverified_money_effect",
    `Cannot verify the completed operation for ${id}. Review the transaction and its linked record before retrying or making a correction.`,
  );
}

export function receipt(
  tx: string,
  operation: Operation,
  target: string,
  amount: number,
  detail: string | null = null,
): Stmt {
  return {
    sql: "INSERT INTO money_domain_receipts (tx_id, operation, target_id, amount_minor, detail_id) VALUES (?, ?, ?, ?, ?)",
    args: [tx, operation, target, amount, detail],
  };
}

/** A key locates a ledger row. It cannot turn a domain-specific posting into a public log entry. */
export function isLedgerReplay(row: Row): boolean {
  if (row.bill_id || row.planned_expense_id || row.iou_id) return false;
  if (row.posting_scope === "ledger") return true;
  // Old plain, unlinked entries can still be replayed. Don't guess the origin of old links.
  return row.posting_scope == null && !row.goal_id && !row.split_group_id;
}

export async function requireCompletedLink(ws: Db, tx: string, link: DomainLink): Promise<void> {
  const column = link.operation === "savings_transfer" ? "goal_id" : PARENT_COLUMN[link.operation];
  const match = await ws.one(
    `SELECT 1 FROM money_domain_receipts r JOIN money_transactions t ON t.id = r.tx_id
     WHERE r.tx_id = ? AND r.operation = ? AND r.target_id = ? AND t.posting_scope = r.operation
       AND t.${column} = r.target_id AND t.deleted_at IS NULL`,
    [tx, link.operation, link.target],
  );
  if (!match) throw unverifiedEffect(tx);
}

/** Verify *all* links before accumulating any reversal. Match both ways (including contributions);
 * a receipt for a different operation must never certify this row. */
export function checkTransactionEffects(row: Row, receipts: Row[], contributions: Row[]) {
  const id = str(row.id);
  const expected = new Set<Row>();
  function match(ops: Operation[], target: string, detail: string | null = null) {
    const found = receipts.find(
      (r) => r.tx_id === id && ops.some((op) => op === r.operation) && r.target_id === target && r.detail_id === detail,
    );
    if (!found) throw unverifiedEffect(id);
    expected.add(found);
    return found;
  }
  const bill = row.bill_id ? match(["bill_payment"], str(row.bill_id)) : null;
  const plan = row.planned_expense_id ? match(["plan_payment"], str(row.planned_expense_id)) : null;
  const group = str(row.split_group_id);
  const iouId = str(row.iou_id);
  const split = group ? (iouId ? match(["split_share"], group, iouId) : match(["split_root"], group)) : null;
  const iou = iouId ? (split ?? match(["iou_origin", "iou_repayment"], iouId)) : null;
  const sc = contributions[0];
  if (contributions.length !== (row.goal_id ? 1 : 0)) throw unverifiedEffect(id);
  if (sc) {
    if (sc.kind !== "transfer" || sc.tx_id !== id || sc.goal_id !== row.goal_id) throw unverifiedEffect(id);
    const proof = match(["savings_transfer"], str(sc.goal_id), str(sc.id));
    if (num(proof.amount_minor) !== num(sc.amount_minor)) throw unverifiedEffect(id);
  }
  if (expected.size !== receipts.length) throw unverifiedEffect(id);
  return { bill, plan, split, iou, savings: sc };
}

export async function transactionEffects(ws: Db, row: Row) {
  const args = [str(row.id)];
  const [proofs = [], contributions = []] = await ws.many([
    { sql: "SELECT * FROM money_domain_receipts WHERE tx_id = ?", args },
    { sql: "SELECT * FROM money_savings_contributions WHERE tx_id = ? AND deleted_at IS NULL", args },
  ]);
  return checkTransactionEffects(row, proofs, contributions);
}

// Read the eligible shares *before* overwriting their accounts, under the same write lock.
// A timestamp or final account cannot distinguish independently assigned siblings in a batch.
export function assignSplitShares(
  row: Row,
  account: string | null,
  at: string,
  unassignedOnly: boolean,
  bulkGuard?: Stmt,
): { receivables: Stmt; shares?: Stmt } {
  const origins = `SELECT t.id, t.iou_id FROM money_transactions t
    JOIN money_domain_receipts s ON s.tx_id = t.id AND s.operation = 'split_share'
      AND s.detail_id = t.iou_id AND s.target_id = t.split_group_id
    JOIN money_domain_receipts r ON r.target_id = s.target_id AND r.operation = 'split_root'
    JOIN money_transactions root ON root.id = r.tx_id AND root.split_group_id = r.target_id
    WHERE root.deleted_at IS NULL AND root.iou_id IS NULL AND t.deleted_at IS NULL
      AND t.split_group_id = ? AND ${row.iou_id ? "t" : "root"}.id = ?
      AND t.account_id IS NOT ? ${unassignedOnly ? "AND t.account_id IS NULL" : ""}`;
  const args = [str(row.split_group_id), str(row.id), account];
  const receivables = {
    sql: `UPDATE money_ious SET account_id = ?, revision = revision + 1, updated_at = ?
          WHERE direction = 'owed_to_me' AND account_id IS NOT ?
            AND (source_tx_id, id) IN (${origins})
            ${bulkGuard ? `AND EXISTS (SELECT 1 FROM money_transactions WHERE ${bulkGuard.sql})` : ""}`,
    args: [account, at, account, ...args, ...(bulkGuard?.args ?? [])],
  };
  if (row.iou_id) return { receivables };
  return {
    receivables,
    shares: {
      sql: `UPDATE money_transactions SET account_id = ?, revision = revision + 1, updated_at = ?
            WHERE (id, iou_id) IN (${origins}) ${bulkGuard ? "AND changes() = 1" : ""}`,
      args: [account, at, ...args],
    },
  };
}
