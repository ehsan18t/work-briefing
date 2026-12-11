import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Checkbox,
  Divider,
  Group,
  Loader,
  Modal,
  NumberInput,
  Paper,
  Progress,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Table,
  Tabs,
  Text,
  TextInput,
  Title,
  Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  IconArchive,
  IconArrowDownLeft,
  IconArrowLeft,
  IconArrowRight,
  IconArrowsLeftRight,
  IconArrowUpRight,
  IconCalculator,
  IconCalendarEvent,
  IconCash,
  IconCheck,
  IconDownload,
  IconEye,
  IconEyeOff,
  IconPigMoney,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlus,
  IconScale,
  IconTrash,
  IconUsers,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getRouteApi, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import type {
  MoneyAccountView,
  MoneyBillView,
  MoneyIouView,
  MoneyPlannedExpenseView,
  MoneySavingsGoalView,
} from "../../../shared/types";
import { ApiError, api } from "../api";
import {
  AffordabilityModal,
  ContributeGoalModal,
  fmtMoney,
  LogTransactionModal,
  maskMoneyText,
  RecordIouModal,
  SaveAccountModal,
  SaveBillModal,
  SavePlannedModal,
} from "../components/money/MoneyModals";
import { useMoneyIntent } from "../components/money/useMoneyIntent";
import { PageHeader } from "../components/ui";
import { newOpId } from "../format";

const PRIVACY_KEY = "wb:money_hidden";
const route = getRouteApi("/money");

function shiftMonth(ym: string, delta: number): string {
  const [y, m] = ym.split("-").map(Number);
  const total = (y ?? 2026) * 12 + ((m ?? 1) - 1) + delta;
  return `${Math.floor(total / 12)}-${String((((total % 12) + 12) % 12) + 1).padStart(2, "0")}`;
}

function urgencyBadge(b: MoneyBillView) {
  if (b.status === "paused")
    return (
      <Badge color="gray" variant="light">
        Paused
      </Badge>
    );
  if (b.status === "trial")
    return (
      <Badge color="violet" variant="light">
        Trial
      </Badge>
    );
  if (b.urgency === "overdue") return <Badge color="red">Overdue</Badge>;
  if (b.urgency === "hard_due") return <Badge color="red">Hard deadline today</Badge>;
  if (b.urgency === "soft_due") return <Badge color="orange">Soft deadline</Badge>;
  if (b.urgency === "soon")
    return (
      <Badge color="yellow" variant="light">
        Due soon
      </Badge>
    );
  return (
    <Badge color="gray" variant="outline">
      Upcoming
    </Badge>
  );
}

export function MoneyPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const searchParams = route.useSearch();
  const tab = searchParams.tab ?? "overview";
  const month = searchParams.month;

  const setTab = (nextTab: string) =>
    navigate({
      to: "/money",
      search: (prev) => ({ ...prev, tab: nextTab }),
      replace: true,
      resetScroll: false,
    });
  const setMonth = (nextMonth: string) =>
    navigate({
      to: "/money",
      search: (prev) => ({ ...prev, month: nextMonth }),
      replace: true,
      resetScroll: false,
    });

  const [hidden, setHidden] = useState<boolean>(() => {
    try {
      return localStorage.getItem(PRIVACY_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [showBreakdown, setShowBreakdown] = useState(false);

  // Modals
  const [logOpen, setLogOpen] = useState(false);
  const [affordOpen, setAffordOpen] = useState(false);
  const [billOpen, setBillOpen] = useState(false);
  const [planOpen, setPlanOpen] = useState(false);
  const [iouOpen, setIouOpen] = useState(false);
  const [accOpen, setAccOpen] = useState(false);
  const [contribGoal, setContribGoal] = useState<MoneySavingsGoalView | null>(null);
  const [reconcileAcc, setReconcileAcc] = useState<MoneyAccountView | null>(null);
  const [reconcileVal, setReconcileVal] = useState<number | string>("");
  const [payPlannedItem, setPayPlannedItem] = useState<MoneyPlannedExpenseView | null>(null);
  const [payPlannedAmt, setPayPlannedAmt] = useState<number | string>("");
  const [payPlannedAcc, setPayPlannedAcc] = useState<string | null>(null);
  const [payPlannedPartial, setPayPlannedPartial] = useState(false);
  const [planPaymentKey, setPlanPaymentKey] = useState("");
  const [planPaymentUncertain, setPlanPaymentUncertain] = useState(false);
  const openPlanPayment = (p: MoneyPlannedExpenseView) => {
    setPayPlannedItem(p);
    setPayPlannedAmt(hidden || !p.remaining_minor ? "" : p.remaining_minor / 100);
    setPayPlannedAcc(p.account_id);
    setPayPlannedPartial(false);
    setPlanPaymentUncertain(false);
    setPlanPaymentKey(newOpId());
  };
  const [payBillItem, setPayBillItem] = useState<MoneyBillView | null>(null);
  const [payBillAmt, setPayBillAmt] = useState<number | string>("");
  const [payBillAcc, setPayBillAcc] = useState<string | null>(null);
  const [settleIouItem, setSettleIouItem] = useState<MoneyIouView | null>(null);
  const [settleIouAmt, setSettleIouAmt] = useState<number | string>("");
  const [settleIouAcc, setSettleIouAcc] = useState<string | null>(null);
  const settlementIntent = useMoneyIntent();
  const [forgiveIouItem, setForgiveIouItem] = useState<MoneyIouView | null>(null);
  const [goalModalOpen, setGoalModalOpen] = useState(false);
  const [goalName, setGoalName] = useState("Save 100k");
  const [goalTarget, setGoalTarget] = useState<number | string>(100000);
  const [goalOpening, setGoalOpening] = useState<number | string>(0);
  const [goalLinkedAcc, setGoalLinkedAcc] = useState<string | null>(null);
  const [targetModalOpen, setTargetModalOpen] = useState(false);
  const [monthTargetVal, setMonthTargetVal] = useState<number | string>("");
  const [budgetCat, setBudgetCat] = useState<string | null>("Food & Dining");
  const [budgetLimit, setBudgetLimit] = useState<number | string>("");
  const [exporting, setExporting] = useState(false);

  // Transaction filters
  const [txQuery, setTxQuery] = useState("");
  const [txKind, setTxKind] = useState<string | null>(null);
  const [txAcc, setTxAcc] = useState<string | null>(null);
  const [txUnassignedOnly, setTxUnassignedOnly] = useState(false);
  const [txAllMonths, setTxAllMonths] = useState(false);

  const togglePrivacy = () => {
    setHidden((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(PRIVACY_KEY, next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  };

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["money"] });
    qc.invalidateQueries({ queryKey: ["brief"] });
    qc.invalidateQueries({ queryKey: ["tasks"] });
    qc.invalidateQueries({ queryKey: ["task"] });
  };

  const summary = useQuery({
    queryKey: ["money", "summary", month ?? "current"],
    queryFn: () => api.moneySummary(month),
  });

  const forecast = useQuery({
    queryKey: ["money", "forecast"],
    queryFn: () => api.moneyForecast(3),
  });

  const activeMonth = summary.data?.month;
  const txFilterMonth = txAllMonths ? undefined : activeMonth;
  const txList = useQuery({
    queryKey: ["money", "transactions", txFilterMonth ?? "all", txQuery, txKind, txAcc, txUnassignedOnly],
    queryFn: () =>
      api.moneyTransactions({
        month: txFilterMonth,
        q: txQuery || undefined,
        kind: txKind || undefined,
        account: txAcc || undefined,
        unassigned_only: txUnassignedOnly,
        limit: 150,
      }),
    enabled: tab === "transactions" && Boolean(activeMonth),
  });

  const allPlannedQuery = useQuery({
    queryKey: ["money", "planned", "open"],
    queryFn: () => api.moneyPlanned(false),
    enabled: tab === "bills",
  });

  const errText = (e: Error) => maskMoneyText(e.message, summary.data?.guardrails.currency || "BDT", hidden);

  const deleteTx = useMutation({
    mutationFn: (id: string) => api.moneyDeleteTransaction(id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "teal",
        title: "Transaction undone",
        message: res.reversed.length ? `Reversed: ${res.reversed.join(", ")}` : `${res.deleted.id} removed.`,
      });
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const assignTx = useMutation({
    mutationFn: ({ id, account }: { id: string; account: string }) => api.moneyAssignAccounts([{ id, account }]),
    onSuccess: (res) => {
      invalidate();
      if (res.errors.length > 0) {
        notifications.show({
          color: "red",
          title: "Assignment failed",
          message: maskMoneyText(res.errors[0]?.error ?? "Failed.", summary.data?.guardrails.currency || "BDT", hidden),
        });
        return;
      }
      notifications.show({ color: "teal", message: "Account assigned." });
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const payBillMut = useMutation({
    mutationFn: () => {
      if (!payBillItem) throw new Error("No bill selected");
      return api.moneyPayBill(payBillItem.id, {
        ...(payBillAmt !== "" ? { amount: Number(payBillAmt) } : {}),
        account_id: payBillAcc ?? "",
      });
    },
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "teal",
        title: `Paid ${res.bill.name}`,
        message:
          res.price_jump_pct && !hidden
            ? `Next due ${res.bill.next_due_date}. Note: ${res.price_jump_pct > 0 ? "+" : ""}${res.price_jump_pct}% vs previous.`
            : `Next due ${res.bill.next_due_date}.`,
      });
      setPayBillItem(null);
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const snoozeBillMut = useMutation({
    mutationFn: (id: string) => api.moneySnoozeBill(id, 2),
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "blue",
        message: `Snoozed ${res.bill.name} (${res.bill.next_soft_due_date ? `soft -> ${res.bill.next_soft_due_date}` : `due -> ${res.bill.next_due_date}`}).`,
      });
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Snooze failed", message: errText(e) }),
  });

  const toggleBillStatusMut = useMutation({
    mutationFn: (b: MoneyBillView) => api.moneySaveBill({ status: b.status === "paused" ? "active" : "paused" }, b.id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "blue", message: `${res.bill.name} is now ${res.bill.status}.` });
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const deleteBillMut = useMutation({
    mutationFn: (id: string) => api.moneyDeleteBill(id),
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "gray", message: "Bill deleted." });
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Delete failed", message: errText(e) }),
  });

  const payPlannedMut = useMutation({
    mutationFn: () => {
      if (!payPlannedItem) throw new Error("No planned spend selected");
      return api.moneyPayPlanned(payPlannedItem.id, {
        ...(payPlannedAmt !== "" ? { amount: Number(payPlannedAmt) } : {}),
        account_id: payPlannedAcc ?? "",
        partial: payPlannedPartial,
        op_id: planPaymentKey,
      });
    },
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "teal",
        message: res.message ?? `Updated "${res.planned.title}" (${res.planned.status}).`,
      });
      setPayPlannedItem(null);
      setPayPlannedPartial(false);
    },
    onError: (e: Error) => {
      setPlanPaymentUncertain(!(e instanceof ApiError && e.status < 500));
      notifications.show({ color: "red", title: "Payment not confirmed", message: errText(e) });
    },
  });

  const cancelPlannedMut = useMutation({
    mutationFn: (id: string) => api.moneyCancelPlanned(id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "gray", message: `Cancelled "${res.planned.title}".` });
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Cancel failed", message: errText(e) }),
  });

  const rolloverMut = useMutation({
    mutationFn: () => api.moneyRolloverPlanned({ to_month: summary.data?.month }),
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "teal",
        message: `Rolled ${res.moved.length} planned item(s) into ${res.to_month}.`,
      });
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Rollover failed", message: errText(e) }),
  });

  const settleIouMut = useMutation({
    mutationFn: () => {
      if (!settleIouItem) throw new Error("No IOU selected");
      return api.moneySettleIou(
        settleIouItem.id,
        settlementIntent.withKey(settleIouItem.id, {
          ...(settleIouAmt !== "" ? { amount: Number(settleIouAmt) } : {}),
          ...(settleIouAcc ? { account_id: settleIouAcc } : {}),
        }),
      );
    },
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "teal", message: `Updated IOU with ${res.iou.person} (${res.iou.status}).` });
      settlementIntent.reset();
      setSettleIouItem(null);
    },
    onError: (e: Error) => {
      settlementIntent.failed(e);
      notifications.show({ color: "red", title: "Repayment not confirmed", message: errText(e) });
    },
  });
  const closeSettlement = () => {
    if (settleIouMut.isPending) return;
    if (settlementIntent.uncertain) invalidate(); // Check the current debt, not the pre-repayment cache.
    settlementIntent.reset();
    setSettleIouItem(null);
  };

  const forgiveIouMut = useMutation({
    mutationFn: (id: string) => api.moneyForgiveIou(id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "gray", message: `Forgave remaining IOU with ${res.iou.person}.` });
      setForgiveIouItem(null);
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const reconcileMut = useMutation({
    mutationFn: () => {
      if (!reconcileAcc) throw new Error("No account");
      if (reconcileVal === "" || !Number.isFinite(Number(reconcileVal))) {
        throw new Error("Enter the actual balance.");
      }
      return api.moneyReconcileAccount(reconcileAcc.id, { actual_balance: Number(reconcileVal) });
    },
    onSuccess: (res) => {
      invalidate();
      notifications.show({
        color: "teal",
        message: `Reconciled ${res.account.name} (adjustment ${fmtMoney(res.delta_minor, res.account.currency, hidden)}).`,
      });
      setReconcileAcc(null);
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const archiveAccMut = useMutation({
    mutationFn: (id: string) => api.moneyArchiveAccount(id),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "gray", message: `Archived account "${res.account.name}".` });
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const saveGoalMut = useMutation({
    mutationFn: () =>
      api.moneySaveGoal({
        name: goalName,
        target: Number(goalTarget),
        opening_saved: Number(goalOpening || 0),
        ...(goalLinkedAcc ? { linked_account_id: goalLinkedAcc } : {}),
      }),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "teal", message: `Created goal "${res.goal.name}".` });
      setGoalName("Save 100k");
      setGoalTarget(100000);
      setGoalOpening(0);
      setGoalLinkedAcc(null);
      setGoalModalOpen(false);
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const setMonthlyTargetMut = useMutation({
    mutationFn: () => api.moneySetMonthlyTarget({ target: Number(monthTargetVal || 0), month: summary.data?.month }),
    onSuccess: (res) => {
      invalidate();
      notifications.show({ color: "teal", message: `Set ${res.month} savings target.` });
      setTargetModalOpen(false);
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const setBudgetMut = useMutation({
    mutationFn: () => {
      const targetCat = budgetCat || "Other";
      const existingBudget = summary.data?.budgets.find((b) => b.category.toLowerCase() === targetCat.toLowerCase());
      return api.moneySetBudget({
        category: targetCat,
        limit: Number(budgetLimit || 0),
        month: existingBudget?.month ?? "*",
      });
    },
    onSuccess: () => {
      invalidate();
      notifications.show({ color: "teal", message: `Saved budget for ${budgetCat}.` });
      setBudgetLimit("");
    },
    onError: (e: Error) => notifications.show({ color: "red", title: "Failed", message: errText(e) }),
  });

  const handleExportCsv = async () => {
    if (hidden && !window.confirm("Hide Balances is ON. Export unmasked amounts to CSV?")) return;
    setExporting(true);
    try {
      const useTxFilters = tab === "transactions";
      const exportAll = useTxFilters && txAllMonths;
      const csv = await api.moneyExportCsv({
        month: exportAll ? undefined : summary.data?.month,
        q: useTxFilters && txQuery ? txQuery : undefined,
        kind: useTxFilters ? (txKind ?? undefined) : undefined,
        account: useTxFilters ? (txAcc ?? undefined) : undefined,
        unassigned_only: useTxFilters ? txUnassignedOnly : false,
      });
      const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `money-${exportAll ? "all" : (summary.data?.month ?? "export")}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      notifications.show({
        color: "red",
        title: "CSV export failed",
        message: err instanceof Error ? errText(err) : "Could not export.",
      });
    } finally {
      setExporting(false);
    }
  };

  if (summary.isPending) {
    return (
      <div className="wb-page">
        <PageHeader title="Money" />
        <Group justify="center" py="xl">
          <Loader />
        </Group>
      </div>
    );
  }
  if (summary.error || !summary.data) {
    return (
      <div className="wb-page">
        <PageHeader title="Money" />
        <Alert color="red" title="Could not load money summary">
          {summary.error instanceof Error ? summary.error.message : "Unknown error"}
        </Alert>
      </div>
    );
  }

  const d = summary.data;
  const g = d.guardrails;
  const cur = d.currency;
  const activeAccounts = d.accounts.filter((a) => !a.archived);
  const accSelectData = activeAccounts.map((a) => ({ value: a.id, label: `${a.name} (${a.type})` }));
  const savingsAccSelectData = activeAccounts
    .filter((a) => a.type === "savings" || a.type === "dps_fdr")
    .map((a) => ({ value: a.id, label: a.name }));
  const expenseCatNames = d.categories.filter((c) => !c.archived && c.kind === "expense").map((c) => c.name);
  const statusColor = g.status === "on_track" ? "teal" : g.status === "caution" ? "yellow" : "red";
  const statusLabel = g.status === "on_track" ? "On track" : g.status === "caution" ? "Caution" : "At risk";
  const maxCatSpend = Math.max(1, ...d.expense_by_category.map((x) => x.amount_minor));
  const maxIncSource = Math.max(1, ...d.income_by_source.map((x) => x.amount_minor));
  const fullPlannedList = allPlannedQuery.data?.planned ?? [
    ...d.previous_month_unfinished_planned,
    ...d.planned_this_month,
    ...d.planned_next_month,
    ...d.planned_undated,
  ];

  return (
    <div className="wb-page">
      <PageHeader
        title="Money"
        action={
          <Group gap="xs" wrap="wrap">
            <Group gap={4}>
              <ActionIcon
                variant="subtle"
                aria-label="Previous month"
                onClick={() => setMonth(shiftMonth(d.month, -1))}
              >
                <IconArrowLeft size={16} />
              </ActionIcon>
              <Badge size="lg" variant="light">
                {d.month}
              </Badge>
              <ActionIcon variant="subtle" aria-label="Next month" onClick={() => setMonth(shiftMonth(d.month, 1))}>
                <IconArrowRight size={16} />
              </ActionIcon>
            </Group>
            <Tooltip label={hidden ? "Show amounts" : "Hide amounts for privacy"}>
              <ActionIcon variant="default" size="lg" onClick={togglePrivacy} aria-label="Toggle privacy blur">
                {hidden ? <IconEye size={17} /> : <IconEyeOff size={17} />}
              </ActionIcon>
            </Tooltip>
            <Button
              size="xs"
              variant="light"
              leftSection={<IconCalculator size={15} />}
              onClick={() => setAffordOpen(true)}
            >
              Can I afford?
            </Button>
            <Button
              size="xs"
              variant="default"
              leftSection={<IconDownload size={15} />}
              loading={exporting}
              onClick={handleExportCsv}
            >
              CSV
            </Button>
            <Button size="xs" leftSection={<IconPlus size={15} />} onClick={() => setLogOpen(true)}>
              Log
            </Button>
          </Group>
        }
      />

      {activeAccounts.length === 0 && (
        <Alert color="blue" mb="md" title="Set up your money locations first">
          <Group justify="space-between" align="center" wrap="wrap">
            <Text size="sm">
              Add your Bank, Mobile Banking (bKash / Nagad), and Cash accounts with your current starting balances (not
              counted as income).
            </Text>
            <Button size="xs" onClick={() => setAccOpen(true)}>
              Add first account
            </Button>
          </Group>
        </Alert>
      )}

      {d.previous_month_unfinished_planned.length > 0 && (
        <Alert color="orange" variant="light" mb="md" title="Unfinished planned expenses from earlier months">
          <Group justify="space-between" align="center" wrap="wrap">
            <Text size="sm">
              {d.previous_month_unfinished_planned.length} planned spend(s) from previous months weren&apos;t paid yet:{" "}
              {d.previous_month_unfinished_planned.map((p) => p.title).join(", ")}.
            </Text>
            <Button
              size="xs"
              variant="light"
              color="orange"
              onClick={() => rolloverMut.mutate()}
              loading={rolloverMut.isPending}
            >
              Roll over to {d.month}
            </Button>
          </Group>
        </Alert>
      )}

      {/* Hero Strip */}
      <SimpleGrid cols={{ base: 1, sm: 2, lg: 4 }} spacing="md" mb="md">
        {/* 1. Strict Safe to Spend */}
        <Paper withBorder p="md" radius="md">
          <Group justify="space-between" mb={4}>
            <Text size="xs" fw={600} tt="uppercase" c="dimmed">
              Safe to spend ({d.month})
            </Text>
            <Badge size="sm" color={statusColor}>
              {statusLabel}
            </Badge>
          </Group>
          <Title order={2} {...(g.safe_to_spend_minor < 0 ? { c: "red" } : {})}>
            {fmtMoney(g.safe_to_spend_minor, cur, hidden)}
          </Title>
          <Text size="xs" c="dimmed" mt={4}>
            {fmtMoney(g.daily_allowance_minor, cur, hidden)}/day across {g.days_left}d left
          </Text>
          <Button size="compact-xs" variant="subtle" mt={6} px={0} onClick={() => setShowBreakdown((x) => !x)}>
            {showBreakdown ? "Hide math" : "Show exact breakdown"}
          </Button>
          {showBreakdown && (
            <Stack gap={3} mt={6} pt={6} style={{ borderTop: "1px solid var(--mantine-color-default-border)" }}>
              <Group justify="space-between">
                <Text size="xs">Liquid (Bank+MFS+Cash)</Text>
                <Text size="xs" fw={500}>
                  {fmtMoney(g.liquid_total_minor, cur, hidden)}
                </Text>
              </Group>
              {g.unassigned_net_outflow_minor !== 0 && (
                <Group justify="space-between">
                  <Text size="xs" c={g.unassigned_net_outflow_minor > 0 ? "orange" : "teal"}>
                    {g.unassigned_net_outflow_minor > 0 ? "− Unassigned spends" : "+ Unassigned inflows"}
                  </Text>
                  <Text size="xs">
                    {g.unassigned_net_outflow_minor > 0 ? "−" : "+"}
                    {fmtMoney(Math.abs(g.unassigned_net_outflow_minor), cur, hidden)}
                  </Text>
                </Group>
              )}
              <Group justify="space-between">
                <Text size="xs">− Unpaid bills &amp; card debt</Text>
                <Text size="xs">−{fmtMoney(g.unpaid_bills_this_month_minor, cur, hidden)}</Text>
              </Group>
              <Group justify="space-between">
                <Text size="xs">− Planned spends</Text>
                <Text size="xs">−{fmtMoney(g.planned_this_month_minor, cur, hidden)}</Text>
              </Group>
              <Group justify="space-between">
                <Text size="xs">− Money you owe</Text>
                <Text size="xs">−{fmtMoney(g.i_owe_minor, cur, hidden)}</Text>
              </Group>
              <Group justify="space-between">
                <Text size="xs">− Remaining savings target</Text>
                <Text size="xs">−{fmtMoney(g.remaining_savings_target_minor, cur, hidden)}</Text>
              </Group>
              {g.earmarked_liquid_minor > 0 && (
                <Group justify="space-between">
                  <Text size="xs">− Earmarked goal savings</Text>
                  <Text size="xs">−{fmtMoney(g.earmarked_liquid_minor, cur, hidden)}</Text>
                </Group>
              )}
              {g.early_salary_ringfenced_minor > 0 && (
                <Group justify="space-between">
                  <Text size="xs" c="teal">
                    − Next month&apos;s early salary
                  </Text>
                  <Text size="xs">−{fmtMoney(g.early_salary_ringfenced_minor, cur, hidden)}</Text>
                </Group>
              )}
            </Stack>
          )}
        </Paper>

        {/* 2. Money Locations */}
        <Paper withBorder p="md" radius="md">
          <Group justify="space-between" mb={6}>
            <Text size="xs" fw={600} tt="uppercase" c="dimmed">
              Where your money is
            </Text>
            {d.locations.unassigned_count > 0 && (
              <Badge
                size="xs"
                color="orange"
                style={{ cursor: "pointer" }}
                onClick={() => {
                  setTxUnassignedOnly(true);
                  setTxAllMonths(true);
                  setTab("transactions");
                }}
              >
                {d.locations.unassigned_count} unassigned
              </Badge>
            )}
          </Group>
          <Stack gap={4}>
            <Group justify="space-between">
              <Text size="sm">Bank</Text>
              <Text size="sm" fw={600}>
                {fmtMoney(d.locations.bank_minor, cur, hidden)}
              </Text>
            </Group>
            <Group justify="space-between">
              <Text size="sm">Mobile Banking</Text>
              <Text size="sm" fw={600}>
                {fmtMoney(d.locations.mfs_minor, cur, hidden)}
              </Text>
            </Group>
            <Group justify="space-between">
              <Text size="sm">Cash</Text>
              <Text size="sm" fw={600}>
                {fmtMoney(d.locations.cash_minor, cur, hidden)}
              </Text>
            </Group>
            {d.locations.savings_minor > 0 && (
              <Group justify="space-between">
                <Text size="sm" c="teal">
                  Savings / DPS
                </Text>
                <Text size="sm" fw={600} c="teal">
                  {fmtMoney(d.locations.savings_minor, cur, hidden)}
                </Text>
              </Group>
            )}
            {g.credit_card_debt_minor > 0 && (
              <Group justify="space-between">
                <Text size="sm" c="red">
                  Credit Card owed
                </Text>
                <Text size="sm" fw={600} c="red">
                  {fmtMoney(g.credit_card_debt_minor, cur, hidden)}
                </Text>
              </Group>
            )}
          </Stack>
        </Paper>

        {/* 3. Month Cashflow & Burn Pace */}
        <Paper withBorder p="md" radius="md">
          <Text size="xs" fw={600} tt="uppercase" c="dimmed" mb={6}>
            {d.month} Cashflow &amp; Pace
          </Text>
          <Stack gap={4}>
            <Group justify="space-between">
              <Text size="sm">Income</Text>
              <Text size="sm" fw={600} c="teal">
                +{fmtMoney(g.month_income_minor, cur, hidden)}
              </Text>
            </Group>
            <Group justify="space-between">
              <Text size="sm">Spent</Text>
              <Text size="sm" fw={600} c="red">
                −{fmtMoney(g.month_expense_minor, cur, hidden)}
              </Text>
            </Group>
            <Group justify="space-between">
              <Text size="sm">Daily burn rate</Text>
              <Text size="sm" fw={600}>
                {fmtMoney(g.daily_burn_rate_minor, cur, hidden)}/d
              </Text>
            </Group>
            {g.projected_savings_breach_date && (
              <Text size="xs" c="orange" mt={2}>
                At this pace, dips into savings ~{g.projected_savings_breach_date}. Cap at{" "}
                {fmtMoney(g.required_daily_cap_minor, cur, hidden)}/d.
              </Text>
            )}
          </Stack>
        </Paper>

        {/* 4. Savings Target & 100k Goal */}
        <Paper withBorder p="md" radius="md">
          <Group justify="space-between" mb={4}>
            <Text size="xs" fw={600} tt="uppercase" c="dimmed">
              Savings ({d.month})
            </Text>
            <Button
              size="compact-xs"
              variant="subtle"
              onClick={() => {
                setMonthTargetVal(hidden ? "" : Math.round(g.monthly_savings_target_minor / 100));
                setTargetModalOpen(true);
              }}
            >
              {g.monthly_savings_is_override ? "Edit override" : "Override"}
            </Button>
          </Group>
          <Text size="sm" fw={600}>
            {fmtMoney(g.saved_this_month_minor, cur, hidden)} / {fmtMoney(g.monthly_savings_target_minor, cur, hidden)}
          </Text>
          <Progress
            mt={6}
            mb={8}
            color="teal"
            value={
              hidden
                ? 0
                : g.monthly_savings_target_minor > 0
                  ? Math.min(100, Math.round((g.saved_this_month_minor / g.monthly_savings_target_minor) * 100))
                  : 0
            }
          />
          {d.goals[0] ? (
            <Stack gap={2}>
              <Group justify="space-between">
                <Text size="xs" fw={600}>
                  {d.goals[0].name}
                </Text>
                <Text size="xs" c="teal">
                  {hidden ? "••%" : `${d.goals[0].pct}%`}
                </Text>
              </Group>
              <Text size="xs" c="dimmed">
                {fmtMoney(d.goals[0].saved_minor, cur, hidden)} / {fmtMoney(d.goals[0].target_minor, cur, hidden)}
                {d.goals[0].planned_eta_month ? ` · ETA ${d.goals[0].planned_eta_month}` : ""}
              </Text>
              <Button
                size="compact-xs"
                variant="light"
                color="teal"
                mt={4}
                onClick={() => setContribGoal(d.goals[0] ?? null)}
              >
                + Save / Earmark
              </Button>
            </Stack>
          ) : (
            <Button size="compact-xs" variant="light" onClick={() => setGoalModalOpen(true)}>
              + Add 100k goal
            </Button>
          )}
        </Paper>
      </SimpleGrid>

      {/* Coaching Insights Banner */}
      {g.explanations.length > 0 && (
        <Alert color={statusColor} variant="light" mb="md" title="Financial pulse">
          <Stack gap={3}>
            {g.explanations.map((line) => (
              <Text key={line} size="sm">
                • {maskMoneyText(line, cur, hidden)}
              </Text>
            ))}
          </Stack>
        </Alert>
      )}

      <Tabs value={tab} onChange={(v) => setTab(v ?? "overview")}>
        <Tabs.List mb="md">
          <Tabs.Tab value="overview" leftSection={<IconCash size={15} />}>
            Overview
          </Tabs.Tab>
          <Tabs.Tab
            value="transactions"
            leftSection={<IconArrowsLeftRight size={15} />}
            rightSection={
              d.locations.unassigned_count > 0 ? (
                <Badge size="xs" color="orange" circle>
                  {d.locations.unassigned_count}
                </Badge>
              ) : undefined
            }
          >
            Transactions
          </Tabs.Tab>
          <Tabs.Tab value="bills" leftSection={<IconCalendarEvent size={15} />}>
            Bills &amp; Planned
          </Tabs.Tab>
          <Tabs.Tab value="people" leftSection={<IconUsers size={15} />}>
            People (IOUs)
          </Tabs.Tab>
          <Tabs.Tab value="accounts" leftSection={<IconPigMoney size={15} />}>
            Accounts &amp; Goals
          </Tabs.Tab>
        </Tabs.List>

        {/* TAB 1: OVERVIEW */}
        <Tabs.Panel value="overview">
          <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
            {/* Upcoming Bills */}
            <Paper withBorder p="md" radius="md">
              <Group justify="space-between" mb="sm">
                <Title order={4}>Upcoming bills</Title>
                <Button size="compact-xs" variant="light" onClick={() => setBillOpen(true)}>
                  + Bill
                </Button>
              </Group>
              {d.upcoming_bills.length === 0 ? (
                <Text size="sm" c="dimmed">
                  No recurring bills yet.
                </Text>
              ) : (
                <Stack gap="xs">
                  {d.upcoming_bills.slice(0, 8).map((b) => (
                    <Group key={b.id} justify="space-between" wrap="wrap" gap="xs">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <Group gap={6} wrap="wrap">
                          <Text size="sm" fw={500} style={{ overflowWrap: "anywhere" }}>
                            {b.name}
                          </Text>
                          {urgencyBadge(b)}
                        </Group>
                        <Text size="xs" c="dimmed">
                          Hard: {b.next_due_date}
                          {b.next_soft_due_date ? ` · Soft: ${b.next_soft_due_date}` : ""}
                          {b.pay_to_account_name ? ` · Card transfer -> ${b.pay_to_account_name}` : ""}
                        </Text>
                      </div>
                      <Group gap={6} wrap="nowrap">
                        <Text size="sm" fw={600}>
                          {fmtMoney(b.expected_amount_minor, cur, hidden)}
                        </Text>
                        <Button
                          size="compact-xs"
                          variant="light"
                          color="teal"
                          onClick={() => {
                            setPayBillItem(b);
                            setPayBillAmt(hidden ? "" : b.expected_amount_minor ? b.expected_amount_minor / 100 : "");
                            setPayBillAcc(b.account_id);
                          }}
                        >
                          Pay
                        </Button>
                      </Group>
                    </Group>
                  ))}
                </Stack>
              )}
            </Paper>

            {/* Planned Spends (This & Next Month) */}
            <Paper withBorder p="md" radius="md">
              <Group justify="space-between" mb="sm">
                <Title order={4}>Planned spends</Title>
                <Button size="compact-xs" variant="light" onClick={() => setPlanOpen(true)}>
                  + Plan spend
                </Button>
              </Group>
              {[...d.planned_this_month, ...d.planned_next_month, ...d.planned_undated].length === 0 ? (
                <Text size="sm" c="dimmed">
                  No planned future spends yet. Add items like &quot;Car service next month ~15k (date TBD)&quot;.
                </Text>
              ) : (
                <Stack gap="xs">
                  {[...d.planned_this_month, ...d.planned_next_month, ...d.planned_undated].slice(0, 8).map((p) => (
                    <Group key={p.id} justify="space-between" wrap="wrap" gap="xs">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <Group gap={6} wrap="wrap">
                          <Text size="sm" fw={500} style={{ overflowWrap: "anywhere" }}>
                            {p.title}
                          </Text>
                          <Badge size="xs" variant="light" color={p.target_month === d.month ? "blue" : "gray"}>
                            {p.due_date ?? (p.target_month ? `${p.target_month} (TBD)` : "Undated")}
                          </Badge>
                        </Group>
                        <Text size="xs" c="dimmed">
                          {p.category}
                          {p.task_id ? ` · Linked ${p.task_id}` : ""}
                        </Text>
                      </div>
                      <Group gap={6} wrap="nowrap">
                        <Text size="sm" fw={600}>
                          {fmtMoney(p.remaining_minor, cur, hidden)}
                        </Text>
                        <Button size="compact-xs" variant="light" onClick={() => openPlanPayment(p)}>
                          Paid
                        </Button>
                      </Group>
                    </Group>
                  ))}
                </Stack>
              )}
            </Paper>

            {/* Expense by Category */}
            <Paper withBorder p="md" radius="md">
              <Title order={4} mb="sm">
                Spending by category ({d.month})
              </Title>
              {d.expense_by_category.length === 0 ? (
                <Text size="sm" c="dimmed">
                  No expenses logged for {d.month} yet.
                </Text>
              ) : (
                <Stack gap="xs">
                  {d.expense_by_category.slice(0, 8).map((row) => (
                    <div key={row.category}>
                      <Group justify="space-between" mb={2}>
                        <Text size="sm">{row.category}</Text>
                        <Text size="sm" fw={600}>
                          {fmtMoney(row.amount_minor, cur, hidden)}
                        </Text>
                      </Group>
                      <Progress
                        value={hidden ? 0 : Math.round((row.amount_minor / maxCatSpend) * 100)}
                        size="sm"
                        color="orange"
                      />
                    </div>
                  ))}
                </Stack>
              )}
            </Paper>

            {/* Income by Source & Category Budgets */}
            <Paper withBorder p="md" radius="md">
              <Title order={4} mb="sm">
                Income by source ({d.month})
              </Title>
              {d.income_by_source.length === 0 ? (
                <Text size="sm" c="dimmed" mb="md">
                  No income logged for {d.month}.
                </Text>
              ) : (
                <Stack gap="xs" mb="md">
                  {d.income_by_source.map((row) => (
                    <div key={row.source}>
                      <Group justify="space-between" mb={2}>
                        <Text size="sm">{row.source}</Text>
                        <Text size="sm" fw={600} c="teal">
                          +{fmtMoney(row.amount_minor, cur, hidden)}
                        </Text>
                      </Group>
                      <Progress
                        value={hidden ? 0 : Math.round((row.amount_minor / maxIncSource) * 100)}
                        size="sm"
                        color="teal"
                      />
                    </div>
                  ))}
                </Stack>
              )}
              <Divider my="sm" />
              <Title order={5} mb="xs">
                Category budgets
              </Title>
              {d.budgets.length === 0 ? (
                <Text size="xs" c="dimmed">
                  Set monthly budgets in Accounts &amp; Goals.
                </Text>
              ) : (
                <Stack gap="xs">
                  {d.budgets.map((b) => (
                    <div key={b.category}>
                      <Group justify="space-between" mb={2}>
                        <Text size="xs" fw={500}>
                          {b.category}
                        </Text>
                        <Text
                          size="xs"
                          c={b.pace_status === "over" ? "red" : b.pace_status === "watch" ? "orange" : "dimmed"}
                        >
                          {fmtMoney(b.spent_minor, cur, hidden)} / {fmtMoney(b.limit_minor, cur, hidden)} (
                          {hidden ? "••%" : `${b.pct}%`})
                        </Text>
                      </Group>
                      <Progress
                        value={hidden ? 0 : Math.min(100, b.pct)}
                        size="sm"
                        color={b.pace_status === "over" ? "red" : b.pace_status === "watch" ? "orange" : "teal"}
                      />
                    </div>
                  ))}
                </Stack>
              )}
            </Paper>
          </SimpleGrid>

          {/* 3-Month Cashflow Forecast */}
          {forecast.error && (
            <Alert color="red" mt="md" title="Could not load forecast">
              {forecast.error instanceof Error ? forecast.error.message : "Failed to load cashflow forecast."}
            </Alert>
          )}
          {forecast.data && forecast.data.forecast.length > 0 && (
            <Paper withBorder p="md" radius="md" mt="md">
              <Title order={4} mb="sm">
                3-month cashflow forecast
              </Title>
              <SimpleGrid cols={{ base: 1, sm: 3 }} spacing="md">
                {forecast.data.forecast.map((f) => (
                  <Paper key={f.month} withBorder p="sm" radius="sm">
                    <Group justify="space-between" mb={4}>
                      <Text fw={600}>{f.month}</Text>
                      {f.ringfenced_income_minor > 0 && (
                        <Badge size="xs" color="teal" variant="light">
                          Early salary in
                        </Badge>
                      )}
                    </Group>
                    <Stack gap={2}>
                      <Group justify="space-between">
                        <Text size="xs" c="dimmed">
                          Expected income
                        </Text>
                        <Text size="xs" c="teal">
                          {fmtMoney(f.expected_income_minor, cur, hidden)}
                        </Text>
                      </Group>
                      <Group justify="space-between">
                        <Text size="xs" c="dimmed">
                          Bills ({f.bill_items.length})
                        </Text>
                        <Text size="xs">−{fmtMoney(f.bills_minor, cur, hidden)}</Text>
                      </Group>
                      <Group justify="space-between">
                        <Text size="xs" c="dimmed">
                          Planned ({f.planned_items.length})
                        </Text>
                        <Text size="xs">−{fmtMoney(f.planned_minor, cur, hidden)}</Text>
                      </Group>
                      <Group justify="space-between">
                        <Text size="xs" c="dimmed">
                          Savings target
                        </Text>
                        <Text size="xs">−{fmtMoney(f.savings_target_minor, cur, hidden)}</Text>
                      </Group>
                      <Divider my={4} />
                      <Group justify="space-between">
                        <Text size="xs" fw={600}>
                          Projected free
                        </Text>
                        <Text size="xs" fw={700} c={f.projected_free_minor < 0 ? "red" : "teal"}>
                          {fmtMoney(f.projected_free_minor, cur, hidden)}
                        </Text>
                      </Group>
                    </Stack>
                  </Paper>
                ))}
              </SimpleGrid>
            </Paper>
          )}
        </Tabs.Panel>

        {/* TAB 2: TRANSACTIONS */}
        <Tabs.Panel value="transactions">
          <Paper withBorder p="md" radius="md">
            <Group mb="sm" gap="sm" wrap="wrap">
              <TextInput
                placeholder="Search merchant, note, #tag..."
                value={txQuery}
                onChange={(e) => setTxQuery(e.currentTarget.value)}
                style={{ flex: 1, minWidth: 180 }}
              />
              <Select
                placeholder="All kinds"
                clearable
                data={["expense", "income", "transfer", "refund", "adjustment"]}
                value={txKind}
                onChange={setTxKind}
                w={140}
              />
              <Select
                placeholder="All accounts"
                clearable
                data={accSelectData}
                value={txAcc}
                onChange={setTxAcc}
                w={170}
                disabled={txUnassignedOnly}
              />
              <Switch
                label="Unassigned only"
                checked={txUnassignedOnly}
                onChange={(e) => setTxUnassignedOnly(e.currentTarget.checked)}
              />
              <Switch
                label="All months"
                checked={txAllMonths}
                onChange={(e) => setTxAllMonths(e.currentTarget.checked)}
              />
            </Group>

            {txList.error ? (
              <Alert color="red" title="Could not load transactions">
                {txList.error instanceof Error ? txList.error.message : "Failed to load."}
              </Alert>
            ) : txList.isPending ? (
              <Loader size="sm" />
            ) : (txList.data?.transactions.length ?? 0) === 0 ? (
              <Text size="sm" c="dimmed" py="md">
                No matching transactions{txAllMonths ? "" : ` in ${d.month}`}.
              </Text>
            ) : (
              <Table.ScrollContainer minWidth={680}>
                <Table striped highlightOnHover>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th>Date</Table.Th>
                      <Table.Th>Details</Table.Th>
                      <Table.Th>Account</Table.Th>
                      <Table.Th>Category</Table.Th>
                      <Table.Th ta="right">Amount</Table.Th>
                      <Table.Th />
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {txList.data?.transactions.map((t) => {
                      const isPositive =
                        t.kind === "income" || t.kind === "refund" || (t.kind === "adjustment" && t.amount_minor >= 0);
                      const isTransfer = t.kind === "transfer";
                      return (
                        <Table.Tr key={t.id}>
                          <Table.Td>
                            <Text size="xs">{t.occurred_on}</Text>
                            {t.budget_month !== t.occurred_on.slice(0, 7) && (
                              <Badge size="xs" variant="light" color="teal">
                                for {t.budget_month}
                              </Badge>
                            )}
                          </Table.Td>
                          <Table.Td>
                            <Group gap={6}>
                              {isPositive ? (
                                <IconArrowDownLeft size={14} color="var(--mantine-color-teal-6)" />
                              ) : isTransfer ? (
                                <IconArrowsLeftRight size={14} color="var(--mantine-color-blue-6)" />
                              ) : (
                                <IconArrowUpRight size={14} color="var(--mantine-color-red-6)" />
                              )}
                              <Text size="sm" fw={500}>
                                {t.merchant || t.category}
                              </Text>
                              <Text size="xs" c="dimmed">
                                {t.id}
                              </Text>
                            </Group>
                            {t.note && (
                              <Text size="xs" c="dimmed">
                                {maskMoneyText(t.note, t.currency, hidden)}
                              </Text>
                            )}
                            {t.tags.length > 0 && (
                              <Group gap={4} mt={2}>
                                {t.tags.map((tg) => (
                                  <Badge key={tg} size="xs" variant="outline">
                                    {tg}
                                  </Badge>
                                ))}
                              </Group>
                            )}
                          </Table.Td>
                          <Table.Td>
                            {t.account_id ? (
                              <Text size="xs">
                                {t.account_name}
                                {t.to_account_name ? ` -> ${t.to_account_name}` : ""}
                              </Text>
                            ) : (
                              <Select
                                size="xs"
                                placeholder="Assign account..."
                                data={accSelectData}
                                value={null}
                                disabled={assignTx.isPending && assignTx.variables?.id === t.id}
                                w={150}
                                onChange={(val) => {
                                  if (val) assignTx.mutate({ id: t.id, account: val });
                                }}
                              />
                            )}
                          </Table.Td>
                          <Table.Td>
                            <Badge size="xs" variant="light">
                              {t.category}
                            </Badge>
                          </Table.Td>
                          <Table.Td ta="right">
                            <Text size="sm" fw={600} c={isPositive ? "teal" : isTransfer ? "blue" : "red"}>
                              {isPositive ? "+" : t.kind === "expense" ? "−" : ""}
                              {fmtMoney(
                                t.kind === "adjustment" ? t.amount_minor : Math.abs(t.amount_minor),
                                t.currency,
                                hidden,
                              )}
                            </Text>
                            {t.fee_minor > 0 && (
                              <Text size="xs" c="dimmed">
                                + fee {fmtMoney(t.fee_minor, t.currency, hidden)}
                              </Text>
                            )}
                          </Table.Td>
                          <Table.Td>
                            <Tooltip label="Undo / Delete transaction">
                              <ActionIcon
                                size="sm"
                                variant="subtle"
                                color="red"
                                onClick={() => deleteTx.mutate(t.id)}
                                loading={deleteTx.isPending && deleteTx.variables === t.id}
                              >
                                <IconTrash size={14} />
                              </ActionIcon>
                            </Tooltip>
                          </Table.Td>
                        </Table.Tr>
                      );
                    })}
                  </Table.Tbody>
                </Table>
              </Table.ScrollContainer>
            )}
          </Paper>
        </Tabs.Panel>

        {/* TAB 3: BILLS & PLANNED */}
        <Tabs.Panel value="bills">
          <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
            <Paper withBorder p="md" radius="md">
              <Group justify="space-between" mb="sm">
                <Title order={4}>Recurring bills</Title>
                <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setBillOpen(true)}>
                  Add bill
                </Button>
              </Group>
              <Stack gap="sm">
                {d.upcoming_bills.length === 0 ? (
                  <Text size="sm" c="dimmed">
                    No recurring bills configured.
                  </Text>
                ) : (
                  d.upcoming_bills.map((b) => (
                    <Paper key={b.id} withBorder p="sm" radius="sm">
                      <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <Group gap={6} wrap="wrap">
                            <Text fw={600} size="sm" style={{ overflowWrap: "anywhere" }}>
                              {b.name}
                            </Text>
                            {urgencyBadge(b)}
                            {b.amount_kind === "variable" && (
                              <Badge size="xs" variant="outline">
                                Variable
                              </Badge>
                            )}
                          </Group>
                          <Text size="xs" c="dimmed" mt={2}>
                            Hard deadline: {b.next_due_date}
                            {b.next_soft_due_date ? ` · Soft deadline: ${b.next_soft_due_date}` : ""} · {b.cycle}
                          </Text>
                        </div>
                        <Text fw={700} size="sm">
                          {fmtMoney(b.expected_amount_minor, cur, hidden)}
                        </Text>
                      </Group>
                      <Group gap="xs" mt="xs" wrap="wrap">
                        <Button
                          size="compact-xs"
                          color="teal"
                          variant="light"
                          leftSection={<IconCheck size={13} />}
                          onClick={() => {
                            setPayBillItem(b);
                            setPayBillAmt(hidden ? "" : b.expected_amount_minor ? b.expected_amount_minor / 100 : "");
                            setPayBillAcc(b.account_id);
                          }}
                        >
                          Mark paid
                        </Button>
                        <Button size="compact-xs" variant="default" onClick={() => snoozeBillMut.mutate(b.id)}>
                          Snooze 2d
                        </Button>
                        <Tooltip label={b.status === "paused" ? "Resume bill" : "Pause bill"}>
                          <ActionIcon
                            size="sm"
                            variant="subtle"
                            onClick={() => toggleBillStatusMut.mutate(b)}
                            aria-label={b.status === "paused" ? "Resume bill" : "Pause bill"}
                          >
                            {b.status === "paused" ? <IconPlayerPlay size={14} /> : <IconPlayerPause size={14} />}
                          </ActionIcon>
                        </Tooltip>
                        <Tooltip label="Delete bill">
                          <ActionIcon
                            size="sm"
                            variant="subtle"
                            color="red"
                            loading={deleteBillMut.isPending && deleteBillMut.variables === b.id}
                            onClick={() => {
                              if (window.confirm(`Delete recurring bill "${b.name}"?`)) deleteBillMut.mutate(b.id);
                            }}
                            aria-label="Delete bill"
                          >
                            <IconTrash size={14} />
                          </ActionIcon>
                        </Tooltip>
                      </Group>
                    </Paper>
                  ))
                )}
              </Stack>
            </Paper>

            <Paper withBorder p="md" radius="md">
              <Group justify="space-between" mb="sm">
                <Title order={4}>Planned expenses ({fullPlannedList.length})</Title>
                <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setPlanOpen(true)}>
                  Plan expense
                </Button>
              </Group>
              <Stack gap="sm">
                {fullPlannedList.length === 0 ? (
                  <Text size="sm" c="dimmed">
                    No planned future expenses yet.
                  </Text>
                ) : (
                  fullPlannedList.map((p) => (
                    <Paper key={p.id} withBorder p="sm" radius="sm">
                      <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <Group gap={6} wrap="wrap">
                            <Text fw={600} size="sm" style={{ overflowWrap: "anywhere" }}>
                              {p.title}
                            </Text>
                            <Badge size="xs" variant="light">
                              {p.due_date ?? (p.target_month ? `${p.target_month} (TBD)` : "Undated")}
                            </Badge>
                          </Group>
                          <Text size="xs" c="dimmed" mt={2}>
                            {p.category}
                            {p.task_id ? ` · Linked task ${p.task_id}` : ""}
                            {p.paid_minor > 0 ? ` · Paid ${fmtMoney(p.paid_minor, cur, hidden)}` : ""}
                          </Text>
                        </div>
                        <Text fw={700} size="sm">
                          {fmtMoney(p.remaining_minor, cur, hidden)}
                        </Text>
                      </Group>
                      <Group gap="xs" mt="xs">
                        <Button size="compact-xs" color="teal" variant="light" onClick={() => openPlanPayment(p)}>
                          Mark paid
                        </Button>
                        <Button
                          size="compact-xs"
                          variant="subtle"
                          color="red"
                          loading={cancelPlannedMut.isPending && cancelPlannedMut.variables === p.id}
                          onClick={() => {
                            if (window.confirm(`Cancel planned expense "${p.title}"?`)) cancelPlannedMut.mutate(p.id);
                          }}
                        >
                          Cancel
                        </Button>
                      </Group>
                    </Paper>
                  ))
                )}
              </Stack>
            </Paper>
          </SimpleGrid>
        </Tabs.Panel>

        {/* TAB 4: PEOPLE (IOUs) */}
        <Tabs.Panel value="people">
          <Paper withBorder p="md" radius="md">
            <Group justify="space-between" mb="md" wrap="wrap">
              <div>
                <Title order={4}>People ledger (Lending &amp; Borrowing)</Title>
                <Text size="xs" c="dimmed">
                  Owed to you: {fmtMoney(g.owed_to_me_minor, cur, hidden)} (never counted in Safe-to-Spend) · You owe:{" "}
                  {fmtMoney(g.i_owe_minor, cur, hidden)}
                </Text>
              </div>
              <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setIouOpen(true)}>
                Record IOU
              </Button>
            </Group>
            {d.people.length === 0 ? (
              <Text size="sm" c="dimmed">
                No open IOUs or split receivables.
              </Text>
            ) : (
              <Stack gap="sm">
                {d.people.map((person) => (
                  <Paper key={person.person} withBorder p="sm" radius="sm">
                    <Group justify="space-between" mb="xs">
                      <Text fw={600}>{person.person}</Text>
                      <Badge color={person.net_minor >= 0 ? "teal" : "red"} size="md">
                        {person.net_minor >= 0
                          ? `Owes you ${fmtMoney(person.net_minor, cur, hidden)}`
                          : `You owe ${fmtMoney(-person.net_minor, cur, hidden)}`}
                      </Badge>
                    </Group>
                    <Stack gap={6}>
                      {person.items.map((item) => (
                        <Group key={item.id} justify="space-between" wrap="wrap">
                          <Text size="xs">
                            {item.direction === "owed_to_me" ? "Lent" : "Borrowed"}{" "}
                            <strong>{fmtMoney(item.remaining_minor, cur, hidden)}</strong>
                            {item.note ? ` — ${maskMoneyText(item.note, cur, hidden)}` : ""}
                            {item.due_date ? ` (due ${item.due_date})` : ""}
                          </Text>
                          <Group gap={6}>
                            <Button
                              size="compact-xs"
                              color="teal"
                              variant="light"
                              onClick={() => {
                                setSettleIouItem(item);
                                setSettleIouAmt(hidden ? "" : item.remaining_minor / 100);
                                setSettleIouAcc(item.account_id);
                              }}
                            >
                              Settle
                            </Button>
                            <Button
                              size="compact-xs"
                              variant="subtle"
                              color="gray"
                              onClick={() => setForgiveIouItem(item)}
                            >
                              Forgive
                            </Button>
                          </Group>
                        </Group>
                      ))}
                    </Stack>
                  </Paper>
                ))}
              </Stack>
            )}
          </Paper>
        </Tabs.Panel>

        {/* TAB 5: ACCOUNTS, GOALS & BUDGETS */}
        <Tabs.Panel value="accounts">
          <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
            {/* Accounts */}
            <Paper withBorder p="md" radius="md">
              <Group justify="space-between" mb="sm">
                <Title order={4}>Accounts &amp; money locations</Title>
                <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setAccOpen(true)}>
                  Add account
                </Button>
              </Group>
              <Stack gap="xs">
                {activeAccounts.map((a) => (
                  <Paper key={a.id} withBorder p="sm" radius="sm">
                    <Group justify="space-between" wrap="wrap" gap="xs">
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <Group gap={6}>
                          <Text fw={600} size="sm">
                            {a.name}
                          </Text>
                          <Badge size="xs" variant="light">
                            {a.type}
                          </Badge>
                        </Group>
                        {a.earmarked_minor > 0 && (
                          <Text size="xs" c="teal">
                            Earmarked: {fmtMoney(a.earmarked_minor, cur, hidden)} · Free:{" "}
                            {fmtMoney(a.available_minor, cur, hidden)}
                          </Text>
                        )}
                      </div>
                      <Group gap="xs" wrap="nowrap">
                        <Text fw={700} size="sm">
                          {fmtMoney(a.balance_minor, cur, hidden)}
                        </Text>
                        <Tooltip label="Reconcile actual balance">
                          <ActionIcon
                            size="sm"
                            variant="light"
                            onClick={() => {
                              setReconcileAcc(a);
                              setReconcileVal(hidden ? "" : a.balance_minor / 100);
                            }}
                          >
                            <IconScale size={14} />
                          </ActionIcon>
                        </Tooltip>
                        <Tooltip label="Archive account">
                          <ActionIcon
                            size="sm"
                            variant="subtle"
                            color="gray"
                            loading={archiveAccMut.isPending && archiveAccMut.variables === a.id}
                            onClick={() => {
                              if (window.confirm(`Archive account "${a.name}"?`)) archiveAccMut.mutate(a.id);
                            }}
                          >
                            <IconArchive size={14} />
                          </ActionIcon>
                        </Tooltip>
                      </Group>
                    </Group>
                  </Paper>
                ))}
              </Stack>
            </Paper>

            {/* Savings Goals & Category Budgets */}
            <Stack gap="md">
              <Paper withBorder p="md" radius="md">
                <Group justify="space-between" mb="sm">
                  <Title order={4}>Cumulative savings goals</Title>
                  <Button size="xs" leftSection={<IconPlus size={14} />} onClick={() => setGoalModalOpen(true)}>
                    Add goal
                  </Button>
                </Group>
                {d.goals.length === 0 ? (
                  <Text size="sm" c="dimmed">
                    Create a goal like &quot;Save 100k&quot; to track progress &amp; live ETA.
                  </Text>
                ) : (
                  <Stack gap="sm">
                    {d.goals.map((goal) => (
                      <Paper key={goal.id} withBorder p="sm" radius="sm">
                        <Group justify="space-between" mb={4}>
                          <Text fw={600} size="sm">
                            {goal.name}
                          </Text>
                          <Badge color="teal">{hidden ? "••%" : `${goal.pct}%`}</Badge>
                        </Group>
                        <Progress value={hidden ? 0 : goal.pct} color="teal" mb={6} />
                        <Text size="xs">
                          {fmtMoney(goal.saved_minor, cur, hidden)} / {fmtMoney(goal.target_minor, cur, hidden)} (
                          {fmtMoney(goal.remaining_minor, cur, hidden)} left)
                        </Text>
                        <Text size="xs" c="dimmed" mt={2}>
                          Planned pace ETA: {goal.planned_eta_month ?? "Set monthly target"}
                          {goal.actual_eta_month ? ` · Actual avg pace ETA: ${goal.actual_eta_month}` : ""}
                        </Text>
                        <Button
                          size="compact-xs"
                          variant="light"
                          color="teal"
                          mt="xs"
                          onClick={() => setContribGoal(goal)}
                        >
                          + Contribute / Earmark
                        </Button>
                      </Paper>
                    ))}
                  </Stack>
                )}
              </Paper>

              <Paper withBorder p="md" radius="md">
                <Title order={4} mb="sm">
                  Monthly category budgets
                </Title>
                <Group align="flex-end" mb="sm" wrap="wrap">
                  <Select
                    label="Category"
                    searchable
                    data={expenseCatNames}
                    value={budgetCat}
                    onChange={setBudgetCat}
                    style={{ flex: 1, minWidth: 150 }}
                  />
                  <NumberInput
                    label={`Limit (${cur})`}
                    placeholder="0 removes"
                    min={0}
                    allowNegative={false}
                    value={budgetLimit}
                    onChange={setBudgetLimit}
                    w={130}
                  />
                  <Button
                    onClick={() => setBudgetMut.mutate()}
                    loading={setBudgetMut.isPending}
                    disabled={budgetLimit === "" || !Number.isFinite(Number(budgetLimit)) || Number(budgetLimit) < 0}
                  >
                    Set
                  </Button>
                </Group>
                <Stack gap={6}>
                  {d.budgets.map((b) => (
                    <Group key={b.category} justify="space-between">
                      <Group gap={6}>
                        <Text size="xs">{b.category}</Text>
                        {b.month !== "*" && (
                          <Badge size="xs" variant="outline">
                            {b.month}
                          </Badge>
                        )}
                      </Group>
                      <Text size="xs" fw={600}>
                        {fmtMoney(b.limit_minor, cur, hidden)}/mo
                      </Text>
                    </Group>
                  ))}
                </Stack>
              </Paper>
            </Stack>
          </SimpleGrid>
        </Tabs.Panel>
      </Tabs>

      {/* Modals */}
      <LogTransactionModal
        opened={logOpen}
        onClose={() => setLogOpen(false)}
        accounts={d.accounts}
        categories={d.categories}
        currency={cur}
        hidden={hidden}
      />
      <AffordabilityModal
        opened={affordOpen}
        onClose={() => setAffordOpen(false)}
        currency={cur}
        hidden={hidden}
        month={d.month}
      />
      <SaveBillModal
        opened={billOpen}
        onClose={() => setBillOpen(false)}
        accounts={d.accounts}
        categories={d.categories}
        currency={cur}
      />
      <SavePlannedModal
        opened={planOpen}
        onClose={() => setPlanOpen(false)}
        categories={d.categories}
        currency={cur}
        defaultMonth={shiftMonth(d.month, 1)}
        hidden={hidden}
      />
      <RecordIouModal opened={iouOpen} onClose={() => setIouOpen(false)} accounts={d.accounts} currency={cur} />
      <SaveAccountModal opened={accOpen} onClose={() => setAccOpen(false)} currency={cur} />
      <ContributeGoalModal
        key={contribGoal?.id ?? "closed"}
        goal={contribGoal}
        onClose={() => setContribGoal(null)}
        accounts={d.accounts}
        currency={cur}
        hidden={hidden}
      />

      {/* Reconcile Modal */}
      <Modal
        opened={Boolean(reconcileAcc)}
        onClose={() => setReconcileAcc(null)}
        title={`Reconcile ${reconcileAcc?.name ?? ""}`}
        size="sm"
      >
        <Stack gap="sm">
          <Text size="xs" c="dimmed">
            Current tracked balance: {reconcileAcc ? fmtMoney(reconcileAcc.balance_minor, cur, hidden) : ""}
          </Text>
          <NumberInput
            label={`Actual balance right now (${cur})`}
            placeholder="Enter actual balance"
            value={reconcileVal}
            onChange={setReconcileVal}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setReconcileAcc(null)}>
              Cancel
            </Button>
            <Button
              onClick={() => reconcileMut.mutate()}
              loading={reconcileMut.isPending}
              disabled={reconcileVal === "" || !Number.isFinite(Number(reconcileVal))}
            >
              Snap balance
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* Pay Bill Modal */}
      <Modal
        opened={Boolean(payBillItem)}
        onClose={() => setPayBillItem(null)}
        title={`Pay ${payBillItem?.name ?? "bill"}`}
        size="sm"
      >
        <Stack gap="sm">
          <NumberInput
            label={`Amount paid (${cur})`}
            placeholder="Enter amount"
            min={1}
            value={payBillAmt}
            onChange={setPayBillAmt}
          />
          <Select
            label="Pay from account (optional)"
            clearable
            data={accSelectData}
            value={payBillAcc}
            onChange={setPayBillAcc}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setPayBillItem(null)}>
              Cancel
            </Button>
            <Button color="teal" onClick={() => payBillMut.mutate()} loading={payBillMut.isPending}>
              Confirm paid
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* Pay Planned Expense Modal */}
      <Modal
        opened={Boolean(payPlannedItem)}
        onClose={() => {
          if (!payPlannedMut.isPending) setPayPlannedItem(null);
        }}
        closeButtonProps={{ disabled: payPlannedMut.isPending }}
        title={`Mark "${payPlannedItem?.title ?? ""}" paid`}
        size="sm"
      >
        <Stack gap="sm">
          {planPaymentUncertain && (
            <Alert color="orange">
              The payment may have been recorded. Retry here with the same details, or check the plan before starting
              another payment.
            </Alert>
          )}
          {payPlannedItem?.remaining_minor === 0 && (
            <Text size="sm">This plan is already covered. Finalize it without posting another payment.</Text>
          )}
          <NumberInput
            label={`Actual amount paid (${cur})`}
            placeholder="Enter amount"
            min={1}
            disabled={payPlannedMut.isPending || planPaymentUncertain || payPlannedItem?.remaining_minor === 0}
            value={payPlannedAmt}
            onChange={setPayPlannedAmt}
          />
          <Select
            label="Paid from account (optional)"
            clearable
            data={accSelectData}
            disabled={payPlannedMut.isPending || planPaymentUncertain || payPlannedItem?.remaining_minor === 0}
            value={payPlannedAcc}
            onChange={setPayPlannedAcc}
          />
          <Checkbox
            label="Partial payment (keep remaining open)"
            disabled={payPlannedMut.isPending || planPaymentUncertain || payPlannedItem?.remaining_minor === 0}
            checked={payPlannedPartial}
            onChange={(e) => setPayPlannedPartial(e.currentTarget.checked)}
          />
          <Group justify="flex-end">
            <Button variant="default" disabled={payPlannedMut.isPending} onClick={() => setPayPlannedItem(null)}>
              Cancel
            </Button>
            <Button
              color="teal"
              onClick={() => payPlannedMut.mutate()}
              loading={payPlannedMut.isPending}
              disabled={payPlannedPartial && !(Number(payPlannedAmt) > 0)}
            >
              {planPaymentUncertain
                ? "Retry payment"
                : payPlannedItem?.remaining_minor === 0
                  ? "Finalize without payment"
                  : "Mark paid"}
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* Settle IOU Modal (Full or Partial + Account selector) */}
      <Modal
        opened={Boolean(settleIouItem)}
        onClose={closeSettlement}
        closeButtonProps={{ disabled: settleIouMut.isPending }}
        title={`Settle IOU with ${settleIouItem?.person ?? ""}`}
        size="sm"
      >
        <Stack gap="sm">
          {settlementIntent.uncertain && (
            <Alert color="orange">
              This repayment may already be recorded. Retry here with the same details, or close and check the People
              ledger before making another payment.
            </Alert>
          )}
          <Text size="xs" c="dimmed">
            Remaining: {settleIouItem ? fmtMoney(settleIouItem.remaining_minor, cur, hidden) : ""}
          </Text>
          <NumberInput
            label={`Repayment amount (${cur})`}
            placeholder="Leave full or enter partial amount"
            min={1}
            disabled={settleIouMut.isPending || settlementIntent.uncertain}
            value={settleIouAmt}
            onChange={setSettleIouAmt}
          />
          <Select
            label="Account (Bank / bKash / Cash)"
            placeholder="Leave empty for Unassigned"
            clearable
            data={accSelectData}
            disabled={settleIouMut.isPending || settlementIntent.uncertain}
            value={settleIouAcc}
            onChange={setSettleIouAcc}
          />
          <Group justify="flex-end">
            <Button variant="default" disabled={settleIouMut.isPending} onClick={closeSettlement}>
              {settlementIntent.uncertain ? "Close and check ledger" : "Cancel"}
            </Button>
            <Button color="teal" onClick={() => settleIouMut.mutate()} loading={settleIouMut.isPending}>
              {settlementIntent.uncertain ? "Retry repayment" : "Record repayment"}
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* Confirm Forgive IOU Modal */}
      <Modal
        opened={Boolean(forgiveIouItem)}
        onClose={() => setForgiveIouItem(null)}
        title="Forgive remaining IOU?"
        size="sm"
      >
        <Stack gap="sm">
          <Text size="sm">
            Forgive <strong>{forgiveIouItem ? fmtMoney(forgiveIouItem.remaining_minor, cur, hidden) : ""}</strong> with{" "}
            <strong>{forgiveIouItem?.person}</strong>? This closes the IOU without changing cash balances and cannot be
            undone.
          </Text>
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setForgiveIouItem(null)}>
              Cancel
            </Button>
            <Button
              color="red"
              onClick={() => forgiveIouItem && forgiveIouMut.mutate(forgiveIouItem.id)}
              loading={forgiveIouMut.isPending}
            >
              Confirm forgive
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* New Savings Goal Modal */}
      <Modal opened={goalModalOpen} onClose={() => setGoalModalOpen(false)} title="Create savings goal" size="sm">
        <Stack gap="sm">
          <TextInput label="Goal name" value={goalName} onChange={(e) => setGoalName(e.currentTarget.value)} required />
          <NumberInput label={`Target amount (${cur})`} min={1} value={goalTarget} onChange={setGoalTarget} required />
          <NumberInput
            label={`Already saved before today (${cur})`}
            min={0}
            value={goalOpening}
            onChange={setGoalOpening}
          />
          {savingsAccSelectData.length > 0 && (
            <Select
              label="Linked savings/DPS account (optional)"
              clearable
              data={savingsAccSelectData}
              value={goalLinkedAcc}
              onChange={setGoalLinkedAcc}
            />
          )}
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setGoalModalOpen(false)}>
              Cancel
            </Button>
            <Button
              color="teal"
              onClick={() => saveGoalMut.mutate()}
              loading={saveGoalMut.isPending}
              disabled={!goalName.trim() || !(Number(goalTarget) > 0)}
            >
              Create goal
            </Button>
          </Group>
        </Stack>
      </Modal>

      {/* Override Monthly Savings Target Modal */}
      <Modal
        opened={targetModalOpen}
        onClose={() => setTargetModalOpen(false)}
        title={`Savings target for ${d.month}`}
        size="sm"
      >
        <Stack gap="sm">
          <NumberInput
            label={`Target to save in ${d.month} (${cur})`}
            description="Overrides your default monthly savings target for this month only (e.g. 5,000 instead of 10,000)"
            min={0}
            placeholder="Enter amount"
            value={monthTargetVal}
            onChange={setMonthTargetVal}
          />
          <Group justify="flex-end">
            <Button variant="default" onClick={() => setTargetModalOpen(false)}>
              Cancel
            </Button>
            <Button
              onClick={() => setMonthlyTargetMut.mutate()}
              loading={setMonthlyTargetMut.isPending}
              disabled={monthTargetVal === "" || !Number.isFinite(Number(monthTargetVal)) || Number(monthTargetVal) < 0}
            >
              Save target
            </Button>
          </Group>
        </Stack>
      </Modal>
    </div>
  );
}
