import { ActionIcon, Badge, Button, Group, Loader, Paper, Select, Switch, Text, Tooltip } from "@mantine/core";
import { IconArrowDownLeft, IconArrowsLeftRight, IconArrowUpRight, IconTrash } from "@tabler/icons-react";
import { fmtMoney, maskMoneyText } from "../../components/money/MoneyModals";
import { accountOptions } from "../../components/money/moneyOptions";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { FieldGroup } from "../../design-system/composites/layout/FieldGroup";
import { ListFilters } from "../../design-system/composites/layout/ListFilters";
import { LoadError } from "../../design-system/composites/layout/LoadError";
import { SearchInput } from "../../design-system/primitives/SearchInput";
import { transactionLabel, useTransactions } from "./hooks/useTransactions";
import styles from "./Money.module.css";
import type { Filters, MoneyView } from "./types/money";

export function Transactions({ data: d, hidden, filters }: MoneyView & { filters: Filters }) {
  const accSelectData = accountOptions(d.accounts);
  const {
    txQuery,
    setTxQuery,
    txKind,
    setTxKind,
    txAcc,
    setTxAcc,
    txUnassignedOnly,
    setTxUnassignedOnly,
    txAllMonths,
    setTxAllMonths,
  } = filters;
  const { confirmation, undoTransaction, txList, loadMore, deleteTx, assignTx, errText } = useTransactions(
    { data: d, hidden },
    filters,
  );
  const page = txList.data?.pages[0];
  const count = page?.transactions.length ?? 0;
  let summary = page ? `Showing ${count} transaction${count === 1 ? "" : "s"}` : "Transactions";
  if (page?.more) summary += " · More available";
  else if (page?.capped || txList.hasNextPage) summary += " · Results may be incomplete";
  return (
    <Paper withBorder p="md" radius="md">
      <ListFilters
        title="Transaction filters"
        summary={summary}
        active={filters.activeCount}
        onReset={filters.clearFilters}
      >
        <FieldGroup mb={{ sm: "sm" }} spacing="sm">
          <SearchInput
            aria-label="Search transactions"
            placeholder="Merchant, note or tag"
            value={txQuery}
            onChange={setTxQuery}
          />
          <Select
            aria-label="Transaction kind"
            placeholder="All kinds"
            clearable
            data={["expense", "income", "transfer", "refund", "adjustment"]}
            value={txKind}
            onChange={setTxKind}
          />
          <Select
            aria-label="Transaction account"
            placeholder="All accounts"
            clearable
            data={accSelectData}
            value={txUnassignedOnly ? null : txAcc}
            onChange={setTxAcc}
            disabled={txUnassignedOnly}
          />
        </FieldGroup>
        <Group mb={{ sm: "sm" }} className="tw:max-sm:gap-2">
          <Switch
            label="Unassigned only"
            checked={txUnassignedOnly}
            onChange={(e) => setTxUnassignedOnly(e.currentTarget.checked)}
          />
          <Switch label="All months" checked={txAllMonths} onChange={(e) => setTxAllMonths(e.currentTarget.checked)} />
        </Group>
      </ListFilters>
      {page && (
        <Text size="sm" c="dimmed" visibleFrom="sm" role="status" className="tw:mb-2">
          {summary}
        </Text>
      )}
      {txList.isPending && (
        <Group role="status">
          <Loader size="sm" /> Loading transactions…
        </Group>
      )}
      {page && count === 0 && (
        <Text size="sm" c="dimmed" py="md">
          {txQuery.trim()
            ? "No matches in this search window."
            : `No matching transactions${txAllMonths ? "" : ` in ${d.month}`}.`}
        </Text>
      )}
      {page && count > 0 && (
        <ul className={styles.transactions}>
          {page.transactions.map((t) => {
            const isPositive =
              t.kind === "income" || t.kind === "refund" || (t.kind === "adjustment" && t.amount_minor >= 0);
            const isTransfer = t.kind === "transfer";
            return (
              <li key={t.id} className={styles.entry}>
                <div className={styles.date}>
                  <Text size="xs">{t.occurred_on}</Text>
                  {t.budget_month !== t.occurred_on.slice(0, 7) && (
                    <Badge size="xs" variant="light" color="success">
                      for {t.budget_month}
                    </Badge>
                  )}
                </div>
                <div className={styles.details}>
                  <Group gap={6}>
                    <div className={styles.transactionTitle}>
                      {isPositive ? (
                        <IconArrowDownLeft size={14} color="var(--wb-success)" />
                      ) : isTransfer ? (
                        <IconArrowsLeftRight size={14} color="var(--wb-accent)" />
                      ) : (
                        <IconArrowUpRight size={14} color="var(--wb-danger)" />
                      )}
                      <Text size="sm" fw={500}>
                        {transactionLabel(t, hidden)}
                      </Text>
                    </div>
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
                </div>
                <div className={styles.account}>
                  {t.account_id ? (
                    <Text size="xs">
                      {t.account_name}
                      {t.to_account_name ? ` → ${t.to_account_name}` : ""}
                    </Text>
                  ) : (
                    <Select
                      size="xs"
                      placeholder="Assign account..."
                      data={accSelectData}
                      value={null}
                      disabled={assignTx.isPending && assignTx.variables?.id === t.id}
                      aria-label={`Assign account to ${t.id}`}
                      onChange={(val) => {
                        if (val) assignTx.mutate({ id: t.id, account: val });
                      }}
                    />
                  )}
                </div>
                <div className={styles.category}>
                  <Badge size="xs" variant="light">
                    {t.category}
                  </Badge>
                </div>
                <div className={styles.amount}>
                  <Text size="sm" fw={600} c={isPositive ? "success" : isTransfer ? "accent" : "danger"}>
                    {isPositive ? "+" : t.kind === "expense" ? "−" : ""}
                    {fmtMoney(t.kind === "adjustment" ? t.amount_minor : Math.abs(t.amount_minor), t.currency, hidden)}
                  </Text>
                  {t.fee_minor > 0 && (
                    <Text size="xs" c="dimmed">
                      + fee {fmtMoney(t.fee_minor, t.currency, hidden)}
                    </Text>
                  )}
                </div>
                <div className={styles.undo}>
                  <Tooltip label="Undo / Delete transaction">
                    <ActionIcon
                      aria-label={`Undo transaction ${t.id}`}
                      variant="subtle"
                      color="danger"
                      onClick={() => undoTransaction(t)}
                      loading={deleteTx.isPending && deleteTx.variables === t.id}
                    >
                      <IconTrash size={14} />
                    </ActionIcon>
                  </Tooltip>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {txList.error && !txList.isFetching ? (
        <LoadError
          title={txList.isFetchNextPageError ? "Could not load more transactions" : "Could not load transactions"}
          message={errText(txList.error)}
          onRetry={txList.isFetchNextPageError ? loadMore : () => txList.refetch()}
        />
      ) : txList.hasNextPage ? (
        <Button variant="light" aria-busy={txList.isFetching} loading={txList.isFetching} onClick={loadMore}>
          {page?.more ? "Load more transactions" : "Search more transactions"}
        </Button>
      ) : page?.capped ? (
        <Text size="sm" c="dimmed" role="status">
          This view checks up to 2,000 transactions. Narrow your filters to find other matches.
        </Text>
      ) : null}
      {confirmation && <ConfirmDialog {...confirmation} />}
    </Paper>
  );
}
