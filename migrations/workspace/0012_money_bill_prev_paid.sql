-- Persist the prior paid amount on bills so variable bills accurately display price_jump_pct in billView.
ALTER TABLE money_bills ADD COLUMN prev_paid_amount_minor INTEGER;
