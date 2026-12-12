import {
  Alert,
  Badge,
  Button,
  Checkbox,
  Group,
  NumberInput,
  SegmentedControl,
  Select,
  Stack,
  Switch,
  TagsInput,
  Text,
  TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type {
  MoneyAccountView,
  MoneyAffordabilityResult,
  MoneyBillView,
  MoneyCategoryView,
  MoneySavingsGoalView,
} from "../../../../shared/types";
import { api } from "../../api";
import { ResponsiveDialog } from "../../design-system/composites/dialogs/ResponsiveDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { SearchSelect } from "../../design-system/primitives/SearchSelect";
import { useMoneyIntent } from "./useMoneyIntent";
import { useMoneyPosting } from "./useMoneyPosting";

export function fmtMoney(minor: number, currency = "BDT", hidden = false): string {
  if (hidden) return "••••";
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const frac = abs % 100;
  const formatted = whole.toLocaleString("en-US");
  const numStr = frac === 0 ? formatted : `${formatted}.${String(frac).padStart(2, "0")}`;
  return `${sign}${numStr} ${currency}`;
}

/** Masks currency amounts in prose/notes/toasts without corrupting dates/counts like "1 day" or "15 Jan". */
export function maskMoneyText(text: string, currency: string, hidden: boolean): string {
  if (!hidden || !text) return text;
  const escaped = currency.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const activeSuffix = new RegExp(`~?[-−+]?~?\\d[\\d,.]*[kKmM]?\\s*${escaped}\\b`, "gi");
  const activePrefix = new RegExp(`\\b${escaped}\\s*~?[-−+]?~?\\d[\\d,.]*[kKmM]?`, "gi");
  return text
    .replace(activeSuffix, "••••")
    .replace(activePrefix, "••••")
    .replace(/~?[-−+]?~?\d[\d,.]*[kKmM]?\s*(?:tk|taka)\b/gi, "••••")
    .replace(/~?[-−+]?~?\d[\d,.]*[kKmM]?\s*[A-Z]{3}\b/g, "••••")
    .replace(/\b[A-Z]{3}\s*~?[-−+]?~?\d[\d,.]*[kKmM]?/g, "••••")
    .replace(/[৳$€£₹¥]\s*~?[-−+]?~?\d[\d,.]*[kKmM]?/g, "••••")
    .replace(/~[-−+]?\d[\d,.]*[kKmM]\b/g, "••••");
}

function useInvalidateMoney() {
  const qc = useQueryClient();
  return () => {
    qc.invalidateQueries({ queryKey: ["money"] });
    qc.invalidateQueries({ queryKey: ["brief"] });
    qc.invalidateQueries({ queryKey: ["tasks"] });
    qc.invalidateQueries({ queryKey: ["task"] });
  };
}

export function ReconcileAccountModal({
  account,
  onClose,
  currency,
  hidden,
}: {
  account: MoneyAccountView;
  onClose: (checkLedger: boolean) => void;
  currency: string;
  hidden: boolean;
}) {
  const [actual, setActual] = useState<number | string>(hidden ? "" : account.balance_minor / 100);
  const invalidate = useInvalidateMoney();
  const posting = useMoneyPosting({
    post: async (body) => {
      const res = await api.moneyReconcileAccount(account.id, body);
      const adjustment = res?.adjustment;
      const verified =
        res?.delta_minor === 0
          ? adjustment === null
          : Boolean(
              adjustment?.id &&
                adjustment.kind === "adjustment" &&
                adjustment.account_id === account.id &&
                adjustment.amount_minor === res?.delta_minor,
            );
      if (res?.account?.id !== account.id || !Number.isInteger(res.delta_minor) || !verified) {
        throw new Error("The server did not return a reconciliation receipt.");
      }
      return res;
    },
    invalidate,
    onClose,
    onReceipt: (res) =>
      notifications.show({
        color: "success",
        message: res.adjustment
          ? `Reconciled ${res.account.name} (adjustment ${fmtMoney(res.delta_minor, res.account.currency, hidden)}).`
          : `Reconciliation confirmed for ${res.account.name}. No adjustment was needed.`,
      }),
    onError: (err) =>
      notifications.show({
        color: "danger",
        title: "Reconciliation not confirmed",
        message: maskMoneyText(err.message, currency, hidden),
      }),
  });
  return (
    <ResponsiveDialog
      opened
      onClose={posting.close}
      closeButtonProps={{ disabled: posting.pending }}
      title={`Reconcile ${account.name}`}
      size="sm"
    >
      <Stack gap="sm">
        {posting.uncertain && (
          <Alert color="warning">
            This reconciliation may already be recorded. Retry it here with the same balance, or close and check the
            ledger.
          </Alert>
        )}
        <Text size="xs" c="dimmed">
          Tracked balance when opened: {fmtMoney(account.balance_minor, currency, hidden)}
        </Text>
        <NumberInput
          label={`Actual balance right now (${currency})`}
          placeholder="Enter actual balance"
          value={actual}
          onChange={setActual}
          disabled={posting.locked}
        />
        <Group justify="flex-end">
          <Button variant="default" onClick={posting.close} disabled={posting.pending}>
            {posting.uncertain ? "Close and check ledger" : "Cancel"}
          </Button>
          <Button
            onClick={() => posting.submit({ actual_balance: Number(actual) })}
            loading={posting.pending}
            disabled={actual === "" || !Number.isFinite(Number(actual))}
          >
            {posting.uncertain ? "Retry reconciliation" : "Snap balance"}
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}

export function PayBillModal({
  bill,
  onClose,
  accountOptions,
  currency,
  hidden,
}: {
  bill: MoneyBillView;
  onClose: () => void;
  accountOptions: { value: string; label: string }[];
  currency: string;
  hidden: boolean;
}) {
  // The parent supplies the bill the user clicked, not a live query result that can advance underneath them.
  const defaultAmount = bill.expected_amount_minor / 100;
  const [amount, setAmount] = useState<number | string>(!hidden && defaultAmount ? defaultAmount : "");
  const [account, setAccount] = useState(bill.account_id);
  const invalidate = useInvalidateMoney();
  const posting = useMoneyPosting({
    post: async (body) => {
      const res = await api.moneyPayBill(bill.id, body);
      // An empty/truncated acknowledgment is not a receipt, even if its HTTP status was 2xx.
      const stale = res?.already_handled === true && res.transaction_id === null;
      const paid = !res?.already_handled && typeof res?.transaction_id === "string" && !!res.transaction_id;
      if (res?.bill?.id !== bill.id || !res.bill.next_due_date || (!stale && !paid)) {
        throw new Error("The server did not return a payment receipt.");
      }
      return res;
    },
    invalidate,
    onClose,
    onReceipt: (res) => {
      if (res.already_handled) {
        notifications.show({
          color: "accent",
          title: "Bill already handled",
          message: `No new payment recorded for ${bill.name} due ${bill.next_due_date}. Next due ${res.bill.next_due_date}.`,
        });
        return;
      }
      notifications.show({
        color: "success",
        title: `Paid ${res.bill.name}`,
        message:
          res.price_jump_pct && !hidden
            ? `Next due ${res.bill.next_due_date}. Note: ${res.price_jump_pct > 0 ? "+" : ""}${res.price_jump_pct}% vs previous.`
            : `Next due ${res.bill.next_due_date}.`,
      });
    },
    onError: (err) =>
      notifications.show({
        color: "danger",
        title: "Payment not confirmed",
        message: maskMoneyText(err.message, currency, hidden),
      }),
  });
  const amountPaid = amount === "" ? defaultAmount : Number(amount);

  return (
    <ResponsiveDialog
      opened
      onClose={posting.close}
      closeButtonProps={{ disabled: posting.pending }}
      title={`Pay ${bill.name}`}
      size="sm"
    >
      <Stack gap="sm">
        <Text size="sm">Due {bill.next_due_date}</Text>
        {posting.uncertain && (
          <Alert color="warning">
            This payment may already be recorded. Retry the same payment here, or close and check the bill before paying
            again.
          </Alert>
        )}
        <NumberInput
          label={`Amount paid (${currency})`}
          placeholder={defaultAmount ? "Use bill amount" : "Enter amount"}
          min={0.01}
          decimalScale={2}
          value={amount}
          disabled={posting.locked}
          onChange={setAmount}
        />
        <Select
          label="Pay from account (optional)"
          clearable
          data={accountOptions}
          value={account}
          disabled={posting.locked}
          onChange={setAccount}
        />
        <Group justify="flex-end">
          <Button variant="default" disabled={posting.pending} onClick={posting.close}>
            {posting.uncertain ? "Close and check bill" : "Cancel"}
          </Button>
          <Button
            loading={posting.pending}
            disabled={!(amountPaid > 0)}
            onClick={() =>
              posting.submit({ amount: amountPaid, account_id: account ?? "", expected_due_date: bill.next_due_date })
            }
          >
            {posting.uncertain ? "Retry payment" : "Confirm paid"}
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}

export function LogTransactionModal({
  onClose,
  accounts,
  categories,
  currency,
  hidden,
}: {
  onClose: (checkLedger: boolean) => void;
  accounts: MoneyAccountView[];
  categories: MoneyCategoryView[];
  currency: string;
  hidden: boolean;
}) {
  const invalidate = useInvalidateMoney();
  const [kind, setKind] = useState<"expense" | "income" | "transfer" | "refund">("expense");
  const [amount, setAmount] = useState<number | string>("");
  const [fee, setFee] = useState<number | string>("");
  const [account, setAccount] = useState<string | null>(null);
  const [toAccount, setToAccount] = useState<string | null>(null);
  const [category, setCategory] = useState<string | null>("Food & Dining");
  const [merchant, setMerchant] = useState("");
  const [note, setNote] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [occurredOn, setOccurredOn] = useState("");
  const [budgetMonth, setBudgetMonth] = useState("");
  const [splitPeople, setSplitPeople] = useState<string[]>([]);

  const accOptions = accounts.filter((a) => !a.archived).map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
  const catOptions = categories
    .filter((c) => !c.archived && (kind === "income" ? c.kind === "income" : c.kind === "expense"))
    .map((c) => c.name);

  const posting = useMoneyPosting({
    post: async (body) => {
      const res = await api.moneyLogTransaction(body);
      if (
        !res?.transaction?.id ||
        res.transaction.kind !== body.kind ||
        !Number.isFinite(res.transaction.amount_minor)
      ) {
        throw new Error("The server did not return a transaction receipt.");
      }
      return res;
    },
    invalidate,
    onClose,
    onReceipt: (res) => {
      notifications.show({
        color: "success",
        title: `Logged ${res.transaction.kind}`,
        message: res.pulse
          ? maskMoneyText(res.pulse, currency, hidden)
          : `${fmtMoney(res.transaction.amount_minor, currency, hidden)} recorded.`,
        autoClose: 6000,
      });
      if (res.duplicate_warning) {
        notifications.show({ color: "warning", title: "Possible duplicate", message: res.duplicate_warning });
      }
    },
    onError: (err) =>
      notifications.show({
        color: "danger",
        title: "Transaction not confirmed",
        message: maskMoneyText(err.message, currency, hidden),
      }),
  });
  const submit = () =>
    posting.submit({
      kind,
      amount: Number(amount),
      ...(kind === "transfer" && fee !== "" && Number(fee) > 0 ? { fee: Number(fee) } : {}),
      ...(account ? { account_id: account } : {}),
      ...(kind === "transfer" && toAccount ? { to_account_id: toAccount } : {}),
      ...(kind !== "transfer" ? { category: category || "Other" } : {}),
      merchant,
      note,
      tags,
      ...(occurredOn ? { occurred_on: occurredOn } : {}),
      ...(budgetMonth ? { budget_month: budgetMonth } : {}),
      ...(kind === "expense" && splitPeople.length > 0
        ? { split_with: splitPeople.map((person) => ({ person })) }
        : {}),
    });

  return (
    <ResponsiveDialog
      opened
      onClose={posting.close}
      closeButtonProps={{ disabled: posting.pending }}
      title="Log transaction"
      size="md"
    >
      <Stack gap="sm">
        {posting.uncertain && (
          <Alert color="warning">
            This transaction may already be recorded. Retry the same transaction here, or close and check the ledger
            before starting another.
          </Alert>
        )}
        <SegmentedControl
          fullWidth
          disabled={posting.locked}
          value={kind}
          onChange={(v) => {
            const next = v as "expense" | "income" | "transfer" | "refund";
            setKind(next);
            setCategory(next === "income" ? "Salary" : "Food & Dining");
          }}
          data={[
            { value: "expense", label: "Expense" },
            { value: "income", label: "Income" },
            { value: "transfer", label: "Transfer" },
            { value: "refund", label: "Refund" },
          ]}
        />
        <FieldGroup>
          <NumberInput
            disabled={posting.locked}
            label={`Amount (${currency})`}
            placeholder="0"
            min={0.01}
            decimalScale={2}
            value={amount}
            onChange={setAmount}
            required
          />
          {kind === "transfer" && (
            <NumberInput
              disabled={posting.locked}
              label={`Fee (${currency}, optional)`}
              placeholder="e.g. 92.50"
              min={0}
              decimalScale={2}
              value={fee}
              onChange={setFee}
            />
          )}
        </FieldGroup>
        <SearchSelect
          disabled={posting.locked}
          label={kind === "transfer" ? "From account" : "Account (leave empty for Unassigned)"}
          placeholder={kind === "transfer" ? "Pick source account" : "Unassigned — label later"}
          clearable
          data={accOptions}
          value={account}
          onChange={setAccount}
        />
        {kind === "transfer" && (
          <SearchSelect
            disabled={posting.locked}
            label="To account (defaults to Cash for withdrawals)"
            placeholder="Pick destination account"
            clearable
            data={accOptions}
            value={toAccount}
            onChange={setToAccount}
          />
        )}
        {kind !== "transfer" && (
          <SearchSelect
            disabled={posting.locked}
            label={kind === "income" ? "Income source" : "Category"}
            data={catOptions}
            value={category}
            onChange={setCategory}
          />
        )}
        <TextInput
          disabled={posting.locked}
          label={kind === "income" ? "Payer / Source name" : "Merchant / Where"}
          placeholder={kind === "income" ? "e.g. Sazim, Client X" : "e.g. Unimart, Uber, ATM"}
          value={merchant}
          onChange={(e) => setMerchant(e.currentTarget.value)}
        />
        <FieldGroup>
          <TextInput
            disabled={posting.locked}
            label="Date (optional)"
            type="date"
            value={occurredOn}
            onChange={(e) => setOccurredOn(e.currentTarget.value)}
          />
          {kind === "income" && (
            <TextInput
              disabled={posting.locked}
              label="Budget month (optional)"
              placeholder="YYYY-MM (auto next mo for late salary)"
              value={budgetMonth}
              onChange={(e) => setBudgetMonth(e.currentTarget.value)}
            />
          )}
        </FieldGroup>
        {kind === "expense" && (
          <TagsInput
            disabled={posting.locked}
            label="Split equally with people (optional)"
            description="Deducts full bill from your account, counts only your share as spend, and creates IOUs for friends"
            placeholder="Type a name and press Enter"
            value={splitPeople}
            onChange={setSplitPeople}
          />
        )}
        <TagsInput
          disabled={posting.locked}
          label="Tags (optional)"
          placeholder="e.g. eid, trip, medical"
          value={tags}
          onChange={setTags}
        />
        <TextInput
          disabled={posting.locked}
          label="Note (optional)"
          value={note}
          onChange={(e) => setNote(e.currentTarget.value)}
        />
        <Group justify="flex-end" mt="xs">
          <Button variant="default" disabled={posting.pending} onClick={posting.close}>
            {posting.uncertain ? "Close and check ledger" : "Cancel"}
          </Button>
          <Button onClick={submit} loading={posting.pending} disabled={!(Number(amount) > 0)}>
            {posting.uncertain ? "Retry transaction" : "Save"}
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}

export function AffordabilityModal({
  opened,
  onClose,
  currency,
  hidden,
  month,
}: {
  opened: boolean;
  onClose: () => void;
  currency: string;
  hidden: boolean;
  month: string;
}) {
  const [amount, setAmount] = useState<number | string>("");
  const [title, setTitle] = useState("");
  const [result, setResult] = useState<MoneyAffordabilityResult | null>(null);

  useEffect(() => {
    if (opened) {
      setAmount("");
      setTitle("");
      setResult(null);
    }
  }, [opened]);

  const check = useMutation({
    mutationFn: () => api.moneyAffordability({ amount: Number(amount), month, ...(title ? { title } : {}) }),
    onSuccess: (d) => setResult(d),
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Error", message: maskMoneyText(err.message, currency, hidden) }),
  });

  const verdictColor =
    result?.verdict === "comfortable"
      ? "success"
      : result?.verdict === "tight" || result?.verdict === "cuts_savings"
        ? "warning"
        : "danger";

  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title={`Can I afford this? (${month})`} size="md">
      <Stack gap="sm">
        <FieldGroup>
          <NumberInput
            label={`Amount (${currency})`}
            placeholder="e.g. 6500"
            min={1}
            value={amount}
            onChange={setAmount}
          />
          <TextInput
            label="Item (optional)"
            placeholder="e.g. Headphones"
            value={title}
            onChange={(e) => setTitle(e.currentTarget.value)}
          />
        </FieldGroup>
        <Button onClick={() => check.mutate()} loading={check.isPending} disabled={!(Number(amount) > 0)}>
          Check impact
        </Button>
        {result && (
          <Alert color={verdictColor} title={<Badge color={verdictColor}>{result.verdict.replace("_", " ")}</Badge>}>
            <Stack gap={6}>
              <Text size="sm">{maskMoneyText(result.summary, currency, hidden)}</Text>
              <Text size="xs" c="dimmed">
                Safe to spend: {fmtMoney(result.safe_before_minor, currency, hidden)} -&gt;{" "}
                {fmtMoney(result.safe_after_minor, currency, hidden)} · Daily allowance:{" "}
                {fmtMoney(result.daily_allowance_before_minor, currency, hidden)} -&gt;{" "}
                {fmtMoney(result.daily_allowance_after_minor, currency, hidden)}
              </Text>
              {result.tradeoffs.map((t) => (
                <Text key={t} size="xs">
                  • {maskMoneyText(t, currency, hidden)}
                </Text>
              ))}
            </Stack>
          </Alert>
        )}
      </Stack>
    </ResponsiveDialog>
  );
}

export function SaveBillModal({
  opened,
  onClose,
  accounts,
  categories,
  currency,
}: {
  opened: boolean;
  onClose: () => void;
  accounts: MoneyAccountView[];
  categories: MoneyCategoryView[];
  currency: string;
}) {
  const invalidate = useInvalidateMoney();
  const [name, setName] = useState("");
  const [amount, setAmount] = useState<number | string>("");
  const [amountKind, setAmountKind] = useState<"fixed" | "variable">("fixed");
  const [category, setCategory] = useState<string | null>("Utilities & Bills");
  const [cycle, setCycle] = useState<string | null>("monthly");
  const [dueDay, setDueDay] = useState<number | string>(10);
  const [softDueDay, setSoftDueDay] = useState<number | string>("");
  const [account, setAccount] = useState<string | null>(null);
  const [payToCard, setPayToCard] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>("active");
  const [autoPay, setAutoPay] = useState(false);

  const accOptions = accounts.filter((a) => !a.archived).map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
  const cardOptions = accounts
    .filter((a) => !a.archived && a.type === "credit_card")
    .map((a) => ({ value: a.id, label: a.name }));
  const catOptions = categories.filter((c) => !c.archived && c.kind === "expense").map((c) => c.name);

  const mut = useMutation({
    mutationFn: () =>
      api.moneySaveBill({
        name,
        amount: amount === "" ? 0 : Number(amount),
        amount_kind: amountKind,
        category: category || "Utilities & Bills",
        cycle: cycle || "monthly",
        due_day: Number(dueDay) || 1,
        ...(softDueDay !== "" ? { soft_due_day: Number(softDueDay) } : {}),
        ...(account ? { account_id: account } : {}),
        ...(payToCard ? { pay_to_account_id: payToCard } : {}),
        status: status || "active",
        auto_pay: autoPay,
      }),
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "success", message: `Saved bill "${name}".` });
      setName("");
      setAmount("");
      setAmountKind("fixed");
      setCategory("Utilities & Bills");
      setCycle("monthly");
      setDueDay(10);
      setSoftDueDay("");
      setAccount(null);
      setPayToCard(null);
      setStatus("active");
      setAutoPay(false);
      onClose();
    },
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Could not save bill", message: err.message }),
  });

  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title="Add recurring bill" size="md">
      <Stack gap="sm">
        <TextInput
          label="Bill name"
          placeholder="e.g. Rent, Internet, DESCO, Family Support"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          required
        />
        <FieldGroup>
          <SegmentedControl
            value={amountKind}
            onChange={(v) => setAmountKind(v as "fixed" | "variable")}
            data={[
              { value: "fixed", label: "Fixed" },
              { value: "variable", label: "Variable" },
            ]}
          />
          <NumberInput label={`Expected (${currency})`} min={0} value={amount} onChange={setAmount} />
        </FieldGroup>
        <FieldGroup>
          <SearchSelect label="Category" data={catOptions} value={category} onChange={setCategory} />
          <Select label="Cycle" data={["weekly", "monthly", "quarterly", "yearly"]} value={cycle} onChange={setCycle} />
        </FieldGroup>
        <FieldGroup>
          <NumberInput
            label="Hard deadline day (1–31)"
            description="Late fee / problem starts after this"
            min={1}
            max={31}
            allowDecimal={false}
            value={dueDay}
            onChange={setDueDay}
          />
          <NumberInput
            label="Soft deadline day (optional)"
            description="Early warning & notification day"
            placeholder="e.g. 5"
            min={1}
            max={31}
            allowDecimal={false}
            value={softDueDay}
            onChange={setSoftDueDay}
          />
        </FieldGroup>
        <FieldGroup>
          <Select label="Default pay from" clearable data={accOptions} value={account} onChange={setAccount} />
          <Select label="Status" data={["active", "trial", "paused"]} value={status} onChange={setStatus} />
        </FieldGroup>
        {cardOptions.length > 0 && (
          <Select
            label="Credit card bill? Pay to card (books as Transfer)"
            clearable
            data={cardOptions}
            value={payToCard}
            onChange={setPayToCard}
          />
        )}
        <Switch label="Auto-pay enabled" checked={autoPay} onChange={(e) => setAutoPay(e.currentTarget.checked)} />
        <Group justify="flex-end" mt="xs">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={() => mut.mutate()}
            loading={mut.isPending}
            disabled={!name.trim() || (amountKind === "fixed" && !(Number(amount) > 0))}
          >
            Save bill
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}

export function SavePlannedModal({
  opened,
  onClose,
  categories,
  currency,
  defaultMonth,
  hidden,
}: {
  opened: boolean;
  onClose: () => void;
  categories: MoneyCategoryView[];
  currency: string;
  defaultMonth: string;
  hidden: boolean;
}) {
  const invalidate = useInvalidateMoney();
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState<number | string>("");
  const [category, setCategory] = useState<string | null>("Other");
  const [targetMonth, setTargetMonth] = useState(defaultMonth);
  const [dueDate, setDueDate] = useState("");
  const [emiMonths, setEmiMonths] = useState<number | string>(1);
  const [createTask, setCreateTask] = useState(false);
  const [notes, setNotes] = useState("");

  useEffect(() => {
    if (opened) setTargetMonth(defaultMonth);
  }, [opened, defaultMonth]);

  const catOptions = categories.filter((c) => !c.archived && c.kind === "expense").map((c) => c.name);
  const mut = useMutation({
    mutationFn: () =>
      api.moneySavePlanned({
        title,
        amount: Number(amount),
        category: category || "Other",
        ...(targetMonth.trim() ? { target_month: targetMonth.trim() } : {}),
        ...(dueDate ? { due_date: dueDate } : {}),
        ...(Number(emiMonths) > 1 ? { emi_months: Number(emiMonths) } : {}),
        create_task: createTask,
        notes,
      }),
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "success",
        message: res.emi_created
          ? `Planned ${res.emi_created.length} monthly installments for "${title}".`
          : `Planned "${title}" (${fmtMoney(res.planned.estimated_minor, currency, hidden)}).`,
      });
      setTitle("");
      setAmount("");
      setDueDate("");
      setEmiMonths(1);
      setCreateTask(false);
      setNotes("");
      onClose();
    },
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Could not plan expense", message: err.message }),
  });

  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title="Plan a future expense" size="md">
      <Stack gap="sm">
        <TextInput
          label="What are you planning to spend on?"
          placeholder="e.g. Car servicing, Mom's gift, Dentist"
          value={title}
          onChange={(e) => setTitle(e.currentTarget.value)}
          required
        />
        <FieldGroup>
          <NumberInput label={`Estimated amount (${currency})`} min={1} value={amount} onChange={setAmount} required />
          <SearchSelect label="Category" data={catOptions} value={category} onChange={setCategory} />
        </FieldGroup>
        <FieldGroup>
          <TextInput
            label="Target month (YYYY-MM, date TBD)"
            placeholder="e.g. 2027-01 (leave blank for undated)"
            value={targetMonth}
            onChange={(e) => setTargetMonth(e.currentTarget.value)}
          />
          <TextInput
            label="Exact date (optional)"
            type="date"
            value={dueDate}
            onChange={(e) => setDueDate(e.currentTarget.value)}
          />
        </FieldGroup>
        <NumberInput
          label="Split as EMI across months (1 = single spend)"
          min={1}
          max={60}
          allowDecimal={false}
          value={emiMonths}
          onChange={setEmiMonths}
        />
        <Checkbox
          label="Also create a linked Personal task (auto-closes when marked paid)"
          checked={createTask}
          onChange={(e) => setCreateTask(e.currentTarget.checked)}
        />
        <TextInput label="Notes (optional)" value={notes} onChange={(e) => setNotes(e.currentTarget.value)} />
        <Group justify="flex-end" mt="xs">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button
            onClick={() => mut.mutate()}
            loading={mut.isPending}
            disabled={!title.trim() || !(Number(amount) > 0)}
          >
            Save plan
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}

export function RecordIouModal({
  opened,
  onClose,
  accounts,
  currency,
}: {
  opened: boolean;
  onClose: () => void;
  accounts: MoneyAccountView[];
  currency: string;
}) {
  const invalidate = useInvalidateMoney();
  const [person, setPerson] = useState("");
  const [direction, setDirection] = useState<"owed_to_me" | "i_owe">("owed_to_me");
  const [amount, setAmount] = useState<number | string>("");
  const [account, setAccount] = useState<string | null>(null);
  const [isPreexisting, setIsPreexisting] = useState(false);
  const [dueDate, setDueDate] = useState("");
  const [note, setNote] = useState("");

  const intent = useMoneyIntent();
  const clearFields = () => {
    setPerson("");
    setAmount("");
    setAccount(null);
    setDueDate("");
    setNote("");
    setIsPreexisting(false);
  };
  const accOptions = accounts.filter((a) => !a.archived).map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
  const mut = useMutation({
    mutationFn: () =>
      api.moneyRecordIou(
        intent.withKey("record", {
          person,
          direction,
          amount: Number(amount),
          ...(!isPreexisting && account ? { account_id: account } : {}),
          is_preexisting: isPreexisting,
          ...(dueDate ? { due_date: dueDate } : {}),
          note,
        }),
      ),
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "success", message: `Recorded IOU with ${person}.` });
      intent.reset();
      clearFields();
      onClose();
    },
    onError: (err: Error) => {
      intent.failed(err);
      notifications.show({ color: "danger", title: "IOU not confirmed", message: err.message });
    },
  });
  const locked = mut.isPending || intent.uncertain;
  const close = () => {
    if (mut.isPending) return;
    // Leaving an uncertain submission explicitly starts a new draft next time.
    if (intent.uncertain) {
      invalidate(); // Refetch the People ledger before the user starts another IOU.
      clearFields();
    }
    intent.reset();
    onClose();
  };

  return (
    <ResponsiveDialog
      opened={opened}
      onClose={close}
      closeButtonProps={{ disabled: mut.isPending }}
      title="Record lending / borrowing"
      size="md"
    >
      <Stack gap="sm">
        {intent.uncertain && (
          <Alert color="warning">
            This IOU may already be recorded. Retry here with the same details, or close and check the People ledger
            before recording another.
          </Alert>
        )}
        <SegmentedControl
          fullWidth
          value={direction}
          disabled={locked}
          onChange={(v) => setDirection(v as "owed_to_me" | "i_owe")}
          data={[
            { value: "owed_to_me", label: "I lent" },
            { value: "i_owe", label: "I borrowed" },
          ]}
        />
        <FieldGroup>
          <TextInput
            label="Person"
            placeholder="e.g. Rafi"
            value={person}
            disabled={locked}
            onChange={(e) => setPerson(e.currentTarget.value)}
            required
          />
          <NumberInput
            label={`Amount (${currency})`}
            min={1}
            value={amount}
            disabled={locked}
            onChange={setAmount}
            required
          />
        </FieldGroup>
        <Checkbox
          label="Already existed before today (Day-1 balance — don't change current cash)"
          checked={isPreexisting}
          disabled={locked}
          onChange={(e) => setIsPreexisting(e.currentTarget.checked)}
        />
        {!isPreexisting && (
          <Select
            label="Account (optional — leave blank for Unassigned)"
            clearable
            data={accOptions}
            value={account}
            disabled={locked}
            onChange={setAccount}
          />
        )}
        <TextInput
          label="Expected payback date (optional)"
          type="date"
          value={dueDate}
          disabled={locked}
          onChange={(e) => setDueDate(e.currentTarget.value)}
        />
        <TextInput
          label="Note (optional)"
          value={note}
          disabled={locked}
          onChange={(e) => setNote(e.currentTarget.value)}
        />
        <Group justify="flex-end" mt="xs">
          <Button variant="default" disabled={mut.isPending} onClick={close}>
            {intent.uncertain ? "Close and check ledger" : "Cancel"}
          </Button>
          <Button
            onClick={() => mut.mutate()}
            loading={mut.isPending}
            disabled={!person.trim() || !(Number(amount) > 0)}
          >
            {intent.uncertain ? "Retry recording" : "Record IOU"}
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}

export function SaveAccountModal({
  opened,
  onClose,
  currency,
}: {
  opened: boolean;
  onClose: () => void;
  currency: string;
}) {
  const invalidate = useInvalidateMoney();
  const [name, setName] = useState("");
  const [type, setType] = useState<string | null>("bank");
  const [opening, setOpening] = useState<number | string>(0);
  const [creditLimit, setCreditLimit] = useState<number | string>("");
  const [statementDay, setStatementDay] = useState<number | string>("");
  const [dueDay, setDueDay] = useState<number | string>("");
  const [aliases, setAliases] = useState<string[]>([]);

  const mut = useMutation({
    mutationFn: () =>
      api.moneySaveAccount({
        name,
        type: type || "bank",
        opening_balance: opening === "" ? 0 : Number(opening),
        ...(type === "credit_card" && creditLimit !== "" ? { credit_limit: Number(creditLimit) } : {}),
        ...(type === "credit_card" && statementDay !== "" ? { statement_day: Number(statementDay) } : {}),
        ...(type === "credit_card" && dueDay !== "" ? { due_day: Number(dueDay) } : {}),
        aliases,
      }),
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "success", message: `Added account "${name}".` });
      setName("");
      setType("bank");
      setOpening(0);
      setCreditLimit("");
      setStatementDay("");
      setDueDay("");
      setAliases([]);
      onClose();
    },
    onError: (err: Error) =>
      notifications.show({ color: "danger", title: "Could not add account", message: err.message }),
  });

  return (
    <ResponsiveDialog opened={opened} onClose={onClose} title="Add money account / location" size="md">
      <Stack gap="sm">
        <TextInput
          label="Account name"
          placeholder="e.g. City Bank, bKash, Cash"
          value={name}
          onChange={(e) => setName(e.currentTarget.value)}
          required
        />
        <Select
          label="Location type"
          data={[
            { value: "bank", label: "Bank" },
            { value: "mfs", label: "Mobile Banking (bKash / Nagad / Rocket)" },
            { value: "cash", label: "Cash" },
            { value: "savings", label: "Savings Account" },
            { value: "dps_fdr", label: "DPS / FDR" },
            { value: "credit_card", label: "Credit Card" },
          ]}
          value={type}
          onChange={setType}
        />
        <NumberInput
          label={`Current / Opening balance (${currency})`}
          description="Day-1 starting balance — does not count as income (use negative for existing credit card debt)"
          value={opening}
          onChange={setOpening}
        />
        {type === "credit_card" && (
          <FieldGroup>
            <NumberInput label={`Credit limit (${currency})`} min={0} value={creditLimit} onChange={setCreditLimit} />
            <NumberInput
              label="Statement day"
              min={1}
              max={31}
              allowDecimal={false}
              value={statementDay}
              onChange={setStatementDay}
            />
            <NumberInput label="Due day" min={1} max={31} allowDecimal={false} value={dueDay} onChange={setDueDay} />
          </FieldGroup>
        )}
        <TagsInput
          label="Short aliases for AI/Telegram (optional)"
          placeholder="e.g. city, main bank"
          value={aliases}
          onChange={setAliases}
        />
        <Group justify="flex-end" mt="xs">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={() => mut.mutate()} loading={mut.isPending} disabled={!name.trim()}>
            Add account
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}

export function ContributeGoalModal({
  goal,
  onClose,
  accounts,
  currency,
  hidden,
}: {
  goal: MoneySavingsGoalView | null;
  onClose: () => void;
  accounts: MoneyAccountView[];
  currency: string;
  hidden: boolean;
}) {
  const invalidate = useInvalidateMoney();
  const intent = useMoneyIntent();
  const [kind, setKind] = useState<"earmark" | "transfer">("earmark");
  const [amount, setAmount] = useState<number | string>("");
  const [account, setAccount] = useState<string | null>(null);
  // The parent keys this draft by goal ID: a separate opening starts fresh, and an open
  // draft keeps its own destination even if the linked account changes after submission.
  const [toAccount, setToAccount] = useState<string | null>(goal?.linked_account_id ?? null);
  const [note, setNote] = useState("");

  const liquidOptions = accounts
    .filter((a) => !a.archived && ["bank", "mfs", "cash"].includes(a.type))
    .map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
  const savingsOptions = accounts
    .filter((a) => !a.archived && ["savings", "dps_fdr"].includes(a.type))
    .map((a) => ({ value: a.id, label: a.name }));

  const mut = useMutation({
    mutationFn: () => {
      if (!goal) throw new Error("No goal selected");
      return api.moneyContributeGoal(
        goal.id,
        intent.withKey(goal.id, {
          amount: Number(amount),
          kind,
          ...(account ? { account } : {}),
          ...(kind === "transfer" && toAccount ? { to_account: toAccount } : {}),
          note,
        }),
      );
    },
    onSuccess: () => {
      invalidate();
      notifications.show({
        color: "success",
        message: `Saved ${hidden ? "••••" : `${amount} ${currency}`} toward "${goal?.name}".`,
      });
      intent.reset();
      onClose();
    },
    onError: (err: Error) => {
      // A later refusal (e.g. the account was archived) cannot settle an earlier lost response.
      if (!intent.uncertain) intent.failed(err);
      notifications.show({
        color: "danger",
        title: "Contribution not confirmed",
        message: maskMoneyText(err.message, currency, hidden),
      });
    },
  });
  const locked = mut.isPending || intent.uncertain;
  const close = () => {
    if (mut.isPending) return;
    if (intent.uncertain) invalidate();
    intent.reset();
    onClose();
  };

  return (
    <ResponsiveDialog
      opened={Boolean(goal)}
      onClose={close}
      closeButtonProps={{ disabled: mut.isPending }}
      title={`Contribute to ${goal?.name ?? "Goal"}`}
      size="md"
    >
      <Stack gap="sm">
        {intent.uncertain && (
          <Alert color="warning">
            This contribution may already be recorded. Retry here with the same details, or close and check the goal
            before contributing again.
          </Alert>
        )}
        <SegmentedControl
          fullWidth
          value={kind}
          disabled={locked}
          onChange={(v) => setKind(v as "earmark" | "transfer")}
          data={[
            { value: "earmark", label: "Earmark" },
            { value: "transfer", label: "Transfer to savings" },
          ]}
        />
        <NumberInput
          label={`Amount (${currency})`}
          min={1}
          value={amount}
          disabled={locked}
          onChange={setAmount}
          required
        />
        <Select
          label={kind === "transfer" ? "From liquid account" : "Held in account (optional)"}
          clearable
          data={liquidOptions}
          value={account}
          disabled={locked}
          onChange={setAccount}
        />
        {kind === "transfer" && (
          <Select
            label="Destination savings/DPS account"
            data={savingsOptions}
            value={toAccount}
            disabled={locked}
            onChange={setToAccount}
          />
        )}
        <TextInput
          label="Note (optional)"
          value={note}
          disabled={locked}
          onChange={(e) => setNote(e.currentTarget.value)}
        />
        <Group justify="flex-end" mt="xs">
          <Button variant="default" disabled={mut.isPending} onClick={close}>
            {intent.uncertain ? "Close and check goal" : "Cancel"}
          </Button>
          <Button onClick={() => mut.mutate()} loading={mut.isPending} disabled={!(Number(amount) > 0)}>
            {intent.uncertain ? "Retry contribution" : "Save contribution"}
          </Button>
        </Group>
      </Stack>
    </ResponsiveDialog>
  );
}
