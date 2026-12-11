-- Only the writer of a completed domain effect creates a receipt. In particular, never
-- infer one for existing transactions from a link column, an operation ID or audit text.
CREATE TABLE money_domain_receipts (
    tx_id TEXT NOT NULL REFERENCES money_transactions(id),
    operation TEXT NOT NULL CHECK (operation IN ('bill_payment', 'plan_payment', 'iou_origin', 'iou_repayment', 'split_root', 'split_share', 'savings_transfer')),
    target_id TEXT NOT NULL,
    detail_id TEXT,
    amount_minor INTEGER NOT NULL,
    PRIMARY KEY (tx_id, operation),
    CHECK ((operation IN ('split_share', 'savings_transfer')) = (detail_id IS NOT NULL))
);

CREATE INDEX idx_money_receipt_target ON money_domain_receipts(operation, target_id);
CREATE UNIQUE INDEX idx_money_receipt_split_root ON money_domain_receipts(target_id) WHERE operation = 'split_root';

-- Identifies the posting interface for operation-key replay, not proof of a domain effect.
-- Remains NULL for historical entries and cannot be set through public entry/edit fields.
ALTER TABLE money_transactions ADD COLUMN posting_scope TEXT
    CHECK (posting_scope IN ('ledger', 'bill_payment', 'plan_payment', 'iou_origin', 'iou_repayment', 'savings_transfer'));
