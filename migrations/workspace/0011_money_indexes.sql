-- Additional lookup indexes for split-group Undo and savings-contribution tx reversal.
CREATE INDEX IF NOT EXISTS idx_money_tx_split ON money_transactions(split_group_id) WHERE split_group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_money_sc_tx ON money_savings_contributions(tx_id) WHERE tx_id IS NOT NULL;
