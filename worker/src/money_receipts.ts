// Server-owned proof of completed bookkeeping. Ledger link columns are display metadata,
// not authority to update another record. There is intentionally no legacy backfill.
import { type Db, DbError, num, type Row, type Stmt, str } from "./db.ts";
import { HttpError } from "./http.ts";

const PARENT = {
  bill_payment: ["money_bills", "bill_id"],
  plan_payment: ["money_planned_expenses", "planned_expense_id"],
  iou_origin: ["money_ious", "iou_id"],
  iou_repayment: ["money_ious", "iou_id"],
} as const;

export type ParentOperation = keyof typeof PARENT;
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

/** The existing second phase: commit the parent mutation and its certificate together, or neither. */
export async function commitParentEffect(
  ws: Db,
  tx: string,
  operation: Exclude<ParentOperation, "bill_payment" | "plan_payment">,
  target: string,
  amount: number,
  change: Stmt,
): Promise<void> {
  const [table, column] = PARENT[operation];
  // Each change writes exactly this PK (origin inserts; the other operations update).
  const matches = `EXISTS (SELECT 1 FROM money_transactions WHERE id = ? AND ${column} = ? AND posting_scope = ? AND deleted_at IS NULL)`;
  const guard =
    operation === "iou_origin"
      ? { sql: matches, args: [tx, target, operation] }
      : { sql: `${matches} AND EXISTS (SELECT 1 FROM ${table} WHERE id = ?)`, args: [tx, target, operation, target] };
  try {
    await ws.tx([change, receipt(tx, operation, target, amount)], guard);
  } catch (err) {
    if (err instanceof DbError && err.guard) throw unverifiedEffect(tx);
    throw err;
  }
}

/** A key locates a ledger row. It cannot turn a domain-specific posting into a public log entry. */
export function isLedgerReplay(row: Row): boolean {
  if (row.bill_id || row.planned_expense_id || row.iou_id) return false;
  if (row.posting_scope === "ledger") return true;
  // Old plain, unlinked entries can still be replayed. Don't guess the origin of old links.
  return row.posting_scope == null && !row.goal_id && !row.split_group_id;
}

export async function requireCompletedLink(ws: Db, tx: string, link: DomainLink): Promise<void> {
  const column = link.operation === "savings_transfer" ? "goal_id" : PARENT[link.operation][1];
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

// Never propagate an account from, or to, a row on the sole strength of a copied split-group ID.
export function assignSplitShares(root: string, group: string, account: string | null, at: string): Stmt {
  return {
    sql: `UPDATE money_transactions SET account_id = ?, revision = revision + 1, updated_at = ?
          WHERE deleted_at IS NULL AND split_group_id = ? AND id IN (
            SELECT s.tx_id FROM money_domain_receipts s JOIN money_domain_receipts r ON r.target_id = s.target_id
            WHERE r.tx_id = ? AND r.operation = 'split_root' AND s.operation = 'split_share'
              AND s.detail_id = money_transactions.iou_id)`,
    args: [account, at, group, root],
  };
}
