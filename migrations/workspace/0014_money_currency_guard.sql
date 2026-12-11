-- Single-unit accounting, not conversion. All changes are schema only. In particular,
-- old monthly targets remain NULL: the old writer never recorded their currency.
ALTER TABLE money_monthly_targets ADD COLUMN currency TEXT;

-- Missing keys in older valid documents had documented defaults. Malformed or explicit
-- null values do not prove a unit or a zero obligation. Never adopt a validation fallback.
ALTER TABLE settings ADD COLUMN money_unit TEXT GENERATED ALWAYS AS (
    CASE WHEN json_valid(data_json) THEN CASE
        WHEN json_type(data_json) <> 'object' THEN NULL
        WHEN json_type(data_json, '$.money') IS NULL THEN 'BDT'
        WHEN json_type(data_json, '$.money') <> 'object' THEN NULL
        WHEN json_type(data_json, '$.money.currency') IS NULL THEN 'BDT'
        WHEN json_type(data_json, '$.money.currency') = 'text'
         AND upper(trim(json_extract(data_json, '$.money.currency'))) GLOB '[A-Z][A-Z][A-Z]'
        THEN upper(trim(json_extract(data_json, '$.money.currency'))) END END
) VIRTUAL;
ALTER TABLE settings ADD COLUMN money_default_target INTEGER GENERATED ALWAYS AS (
    CASE WHEN json_valid(data_json) THEN CASE
        WHEN json_type(data_json) <> 'object' THEN NULL
        WHEN json_type(data_json, '$.money') IS NULL THEN 0
        WHEN json_type(data_json, '$.money') <> 'object' THEN NULL
        WHEN json_type(data_json, '$.money.default_monthly_savings_minor') IS NULL THEN 0
        WHEN json_type(data_json, '$.money.default_monthly_savings_minor') = 'integer'
         AND json_extract(data_json, '$.money.default_monthly_savings_minor') BETWEEN 0 AND 100000000000
        THEN json_extract(data_json, '$.money.default_monthly_savings_minor') END END
) VIRTUAL;

CREATE VIEW money_currency_settings AS
    SELECT money_unit AS currency, money_default_target AS default_target FROM settings WHERE id = 1
    UNION ALL SELECT 'BDT', 0 WHERE NOT EXISTS (SELECT 1 FROM settings WHERE id = 1);

-- For Settings, even archived records, reversed receipts and zero-valued accounts belong
-- to a unit. Category seeds and numeric ID allocators do not. EXISTS only needs one row.
CREATE VIEW money_currency_lock AS
    SELECT 1 AS locked FROM money_accounts
    UNION ALL SELECT 1 AS locked FROM money_transactions
    UNION ALL SELECT 1 AS locked FROM money_bills
    UNION ALL SELECT 1 AS locked FROM money_planned_expenses
    UNION ALL SELECT 1 AS locked FROM money_ious
    UNION ALL SELECT 1 AS locked FROM money_savings_goals
    UNION ALL SELECT 1 AS locked FROM money_budgets
    UNION ALL SELECT 1 AS locked FROM money_monthly_targets
    UNION ALL SELECT 1 AS locked FROM money_savings_contributions
    UNION ALL SELECT 1 AS locked FROM money_domain_receipts
    UNION ALL SELECT 1 AS locked FROM money_audit_log
    UNION ALL SELECT 1 FROM money_meta WHERE key = 'currency:linked-plan';

CREATE TRIGGER money_unit_settings_update AFTER UPDATE OF data_json ON settings
WHEN NEW.money_unit IS NOT OLD.money_unit
BEGIN SELECT CASE WHEN OLD.money_default_target IS NULL
                   OR (OLD.money_unit IS NULL AND EXISTS (SELECT 1 FROM money_currency_lock))
                  THEN RAISE(ABORT, 'money_currency_unverified')
                  WHEN OLD.money_default_target <> 0 OR EXISTS (SELECT 1 FROM money_currency_lock)
                  THEN RAISE(ABORT, 'money_currency_locked') END; END;
CREATE TRIGGER money_unit_settings_insert AFTER INSERT ON settings
WHEN NEW.money_unit IS NOT 'BDT' AND EXISTS (SELECT 1 FROM money_currency_lock)
BEGIN SELECT RAISE(ABORT, 'money_currency_locked'); END;

-- Cheap currency evidence even when the whole ledger agrees (indexed lower/upper bounds).
CREATE INDEX idx_money_accounts_currency ON money_accounts(currency COLLATE NOCASE);
CREATE INDEX idx_money_transactions_currency ON money_transactions(currency COLLATE NOCASE);
CREATE INDEX idx_money_bills_currency ON money_bills(currency COLLATE NOCASE);
CREATE INDEX idx_money_planned_expenses_currency ON money_planned_expenses(currency COLLATE NOCASE);
CREATE INDEX idx_money_ious_currency ON money_ious(currency COLLATE NOCASE);
CREATE INDEX idx_money_savings_goals_currency ON money_savings_goals(currency COLLATE NOCASE);
CREATE INDEX idx_money_budgets_currency ON money_budgets(currency COLLATE NOCASE);
CREATE INDEX idx_money_monthly_targets_currency ON money_monthly_targets(currency COLLATE NOCASE);
CREATE INDEX idx_money_contribution_goal_unit ON money_savings_contributions(goal_id);
CREATE VIEW money_recorded_units AS
    SELECT currency FROM money_accounts
    UNION ALL SELECT currency FROM money_transactions
    UNION ALL SELECT currency FROM money_bills
    UNION ALL SELECT currency FROM money_planned_expenses
    UNION ALL SELECT currency FROM money_ious
    UNION ALL SELECT currency FROM money_savings_goals
    UNION ALL SELECT currency FROM money_budgets
    UNION ALL SELECT currency FROM money_monthly_targets;

CREATE VIEW money_currency_status AS
    SELECT s.currency, s.default_target,
        (s.currency IS NULL OR s.default_target IS NULL
         OR EXISTS (SELECT 1 FROM money_recorded_units WHERE currency COLLATE NOCASE < s.currency)
         OR EXISTS (SELECT 1 FROM money_recorded_units WHERE currency COLLATE NOCASE > s.currency)
         OR EXISTS (SELECT 1 FROM (SELECT DISTINCT goal_id FROM money_savings_contributions) c
                    WHERE NOT EXISTS (SELECT 1 FROM money_savings_goals g WHERE g.id = c.goal_id))
         OR EXISTS (SELECT 1 FROM (SELECT DISTINCT tx_id FROM money_domain_receipts) r
                    WHERE NOT EXISTS (SELECT 1 FROM money_transactions t WHERE t.id = r.tx_id)))
         AS inconsistent,
        EXISTS (SELECT 1 FROM money_monthly_targets WHERE currency IS NULL) AS unknown_targets
    FROM money_currency_settings s;

-- Check the writer's unit in the *same* transaction as its effects. The no-storage view
-- also lets an older stamped writer fail safely and never inserts a lock on a mere read.
CREATE VIEW money_currency_fence AS SELECT NULL AS expected, 0 AS inspect, 0 AS require_targets WHERE 0;
CREATE TRIGGER money_currency_fence_insert INSTEAD OF INSERT ON money_currency_fence BEGIN
    SELECT CASE WHEN (SELECT currency FROM money_currency_settings) IS NULL THEN RAISE(ABORT, 'money_currency_unverified')
                WHEN NEW.expected IS NOT (SELECT currency FROM money_currency_settings) THEN RAISE(ABORT, 'money_currency_changed')
                WHEN NEW.inspect AND (SELECT inconsistent FROM money_currency_status) THEN RAISE(ABORT, 'money_currency_unverified')
                WHEN NEW.require_targets AND EXISTS (SELECT 1 FROM money_monthly_targets WHERE currency IS NULL) THEN RAISE(ABORT, 'money_currency_target_unverified') END; END;

-- The default target is also a monetary write, even if the rest of Settings is not.
-- An unchanged default/unchanged unit never obstructs notification or other settings.
CREATE TRIGGER money_default_unit_update AFTER UPDATE OF data_json ON settings
WHEN NEW.money_unit IS OLD.money_unit AND NEW.money_default_target IS NOT OLD.money_default_target
BEGIN INSERT INTO money_currency_fence(expected, inspect, require_targets)
    VALUES (CASE WHEN OLD.money_default_target IS NULL THEN RAISE(ABORT, 'money_currency_unverified')
                 ELSE NEW.money_unit END, 1, 1); END;
CREATE TRIGGER money_default_unit_insert AFTER INSERT ON settings
WHEN NEW.money_unit = 'BDT' AND NEW.money_default_target IS NOT 0
BEGIN INSERT INTO money_currency_fence(expected, inspect, require_targets) VALUES (NEW.money_unit, 1, 1); END;

-- These first writes can race a settings change even from a pre-0014 Worker. An older
-- monthly-target writer cannot attest a unit and must be upgraded, not guessed.
CREATE TRIGGER money_accounts_unit_insert BEFORE INSERT ON money_accounts
WHEN NEW.currency IS NULL OR NEW.currency IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;
CREATE TRIGGER money_transactions_unit_insert BEFORE INSERT ON money_transactions
WHEN NEW.currency IS NULL OR NEW.currency IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;
CREATE TRIGGER money_bills_unit_insert BEFORE INSERT ON money_bills
WHEN NEW.currency IS NULL OR NEW.currency IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;
CREATE TRIGGER money_planned_expenses_unit_insert BEFORE INSERT ON money_planned_expenses
WHEN NEW.currency IS NULL OR NEW.currency IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;
CREATE TRIGGER money_ious_unit_insert BEFORE INSERT ON money_ious
WHEN NEW.currency IS NULL OR NEW.currency IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;
CREATE TRIGGER money_savings_goals_unit_insert BEFORE INSERT ON money_savings_goals
WHEN NEW.currency IS NULL OR NEW.currency IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;
CREATE TRIGGER money_budgets_unit_insert BEFORE INSERT ON money_budgets
WHEN NEW.currency IS NULL OR NEW.currency IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;
CREATE TRIGGER money_monthly_targets_unit_insert BEFORE INSERT ON money_monthly_targets
WHEN NEW.currency IS NULL OR NEW.currency IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;

-- An updated Worker never upgrades an old target silently, even on UPSERT. Old workers
-- cannot change these amounts: they supplied no unit, including on a conflict update.
CREATE TRIGGER money_monthly_targets_unit_update BEFORE UPDATE ON money_monthly_targets
WHEN OLD.currency IS NULL OR NEW.currency IS NOT OLD.currency
BEGIN SELECT RAISE(ABORT, 'money_currency_target_unverified'); END;

-- A linked plan's optional task/reminder is itself a published amount in a named unit.
-- Bind that first link with its creation, so Settings cannot switch during plan setup.
CREATE TRIGGER money_plan_link_unit BEFORE INSERT ON money_meta
WHEN NEW.key = 'currency:linked-plan' AND NEW.value IS NOT (SELECT currency FROM money_currency_settings)
BEGIN SELECT RAISE(ABORT, 'money_currency_changed'); END;
