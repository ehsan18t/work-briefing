-- Personal Money Tracker: accounts/locations, integer-minor-unit ledger, bills (soft & hard deadlines),
-- flexible planned expenses (date TBD / EMIs / optional task link), people IOU ledger,
-- cumulative savings goals (transfers + virtual earmarks), monthly savings targets, category budgets, and audit log.
-- Stored completely outside jobs/snapshot.py ENGINE_TABLES so GitHub Actions refreshes never touch money data.

CREATE TABLE IF NOT EXISTS money_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS money_accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    type TEXT NOT NULL,
    currency TEXT NOT NULL DEFAULT 'BDT',
    opening_balance_minor INTEGER NOT NULL DEFAULT 0,
    credit_limit_minor INTEGER NOT NULL DEFAULT 0,
    statement_day INTEGER,
    due_day INTEGER,
    archived INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_money_accounts_type ON money_accounts(archived, type, name);

CREATE TABLE IF NOT EXISTS money_categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '',
    is_default INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    sort_order INTEGER NOT NULL DEFAULT 100,
    created_at TEXT NOT NULL,
    UNIQUE(name, kind)
);

CREATE TABLE IF NOT EXISTS money_transactions (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    amount_minor INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'BDT',
    fee_minor INTEGER NOT NULL DEFAULT 0,
    account_id TEXT,
    to_account_id TEXT,
    category TEXT NOT NULL DEFAULT 'Other',
    merchant TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    occurred_on TEXT NOT NULL,
    budget_month TEXT NOT NULL,
    planned_expense_id TEXT,
    bill_id TEXT,
    iou_id TEXT,
    goal_id TEXT,
    split_group_id TEXT,
    op_id TEXT UNIQUE,
    deleted_at TEXT,
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_money_tx_month ON money_transactions(deleted_at, budget_month, occurred_on DESC);
CREATE INDEX IF NOT EXISTS idx_money_tx_account ON money_transactions(deleted_at, account_id, occurred_on DESC);
CREATE INDEX IF NOT EXISTS idx_money_tx_to_account ON money_transactions(deleted_at, to_account_id);
CREATE INDEX IF NOT EXISTS idx_money_tx_unassigned ON money_transactions(deleted_at, account_id, kind);
CREATE INDEX IF NOT EXISTS idx_money_tx_occurred ON money_transactions(deleted_at, occurred_on DESC, id DESC);

CREATE TABLE IF NOT EXISTS money_bills (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Utilities & Bills',
    amount_kind TEXT NOT NULL DEFAULT 'fixed',
    expected_amount_minor INTEGER NOT NULL DEFAULT 0,
    last_paid_amount_minor INTEGER,
    currency TEXT NOT NULL DEFAULT 'BDT',
    account_id TEXT,
    pay_to_account_id TEXT,
    cycle TEXT NOT NULL DEFAULT 'monthly',
    due_day INTEGER NOT NULL DEFAULT 1,
    soft_due_day INTEGER,
    soft_days_before INTEGER,
    next_due_date TEXT NOT NULL,
    next_soft_due_date TEXT,
    auto_pay INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active',
    remind_days_before INTEGER NOT NULL DEFAULT 3,
    notes TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_money_bills_due ON money_bills(status, next_due_date);

CREATE TABLE IF NOT EXISTS money_planned_expenses (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'Other',
    estimated_minor INTEGER NOT NULL,
    paid_minor INTEGER NOT NULL DEFAULT 0,
    actual_minor INTEGER,
    currency TEXT NOT NULL DEFAULT 'BDT',
    target_month TEXT,
    due_date TEXT,
    account_id TEXT,
    emi_group_id TEXT,
    emi_index INTEGER,
    emi_total INTEGER,
    task_id TEXT,
    reminder_id TEXT,
    status TEXT NOT NULL DEFAULT 'planned',
    notes TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_money_planned_month ON money_planned_expenses(status, target_month, due_date);

CREATE TABLE IF NOT EXISTS money_ious (
    id TEXT PRIMARY KEY,
    person TEXT NOT NULL,
    direction TEXT NOT NULL,
    principal_minor INTEGER NOT NULL,
    remaining_minor INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'BDT',
    is_preexisting INTEGER NOT NULL DEFAULT 0,
    account_id TEXT,
    source_tx_id TEXT,
    due_date TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    note TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_money_ious_open ON money_ious(status, direction, person);

CREATE TABLE IF NOT EXISTS money_savings_goals (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    target_minor INTEGER NOT NULL,
    opening_saved_minor INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'BDT',
    linked_account_id TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    notes TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS money_savings_contributions (
    id TEXT PRIMARY KEY,
    goal_id TEXT NOT NULL,
    month TEXT NOT NULL,
    amount_minor INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'earmark',
    tx_id TEXT,
    account_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    deleted_at TEXT,
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_money_sc_goal ON money_savings_contributions(deleted_at, goal_id, month);
CREATE INDEX IF NOT EXISTS idx_money_sc_month ON money_savings_contributions(deleted_at, month);

CREATE TABLE IF NOT EXISTS money_monthly_targets (
    month TEXT PRIMARY KEY,
    savings_target_minor INTEGER NOT NULL,
    closed_at TEXT,
    notes TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS money_budgets (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    month TEXT NOT NULL DEFAULT '*',
    limit_minor INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'BDT',
    updated_at TEXT NOT NULL,
    UNIQUE(category, month)
);

CREATE TABLE IF NOT EXISTS money_audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_money_audit_time ON money_audit_log(created_at DESC);
