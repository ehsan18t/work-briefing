import { Badge, Group, Loader, Tabs } from "@mantine/core";
import { IconArrowsLeftRight, IconCalendarEvent, IconCash, IconPigMoney, IconUsers } from "@tabler/icons-react";
import { maskMoneyText } from "../components/money/MoneyModals";
import { LoadError } from "../design-system/composites/layout/LoadError";
import { PageHeader } from "../design-system/composites/layout/PageHeader";
import { SectionNavigation } from "../design-system/composites/layout/SectionNavigation";
import { Accounts } from "../features/money/Accounts";
import { Bills } from "../features/money/Bills";
import { useMoneyDialogs } from "../features/money/hooks/useMoneyDialogs";
import { useMoneyPage } from "../features/money/hooks/useMoneyPage";
import { useTransactionFilters } from "../features/money/hooks/useTransactionFilters";
import styles from "../features/money/Money.module.css";
import { MoneyDialogs } from "../features/money/MoneyDialogs";
import { MoneyOverview } from "../features/money/MoneyOverview";
import { MoneyToolbar } from "../features/money/MoneyToolbar";
import { People } from "../features/money/People";
import { Transactions } from "../features/money/Transactions";

export function Money() {
  const { summary, tab, setTab, setMonth, hidden, togglePrivacy } = useMoneyPage();
  const dialogs = useMoneyDialogs(setTab);
  const filters = useTransactionFilters(summary.data?.month, setTab);
  const d = summary.data;
  const view = d ? { data: d, hidden } : null;
  const navigation = (
    <SectionNavigation
      label="Money section"
      sections={[
        { value: "overview", label: "Overview", icon: <IconCash size={16} /> },
        {
          value: "transactions",
          label: "Transactions",
          icon: <IconArrowsLeftRight size={16} />,
          badge:
            d && d.locations.unassigned_count > 0 ? (
              <Badge size="xs" color="warning" circle>
                {d.locations.unassigned_count}
              </Badge>
            ) : null,
        },
        { value: "bills", label: "Bills & Planned", icon: <IconCalendarEvent size={16} /> },
        { value: "people", label: "People (IOUs)", icon: <IconUsers size={16} /> },
        { value: "accounts", label: "Accounts & Goals", icon: <IconPigMoney size={16} /> },
      ]}
    />
  );
  return (
    <div className={styles.page}>
      <Tabs variant="unstyled" value={tab} onChange={(v) => setTab(v ?? "overview")}>
        <div className="tw:mb-4">
          {view ? (
            <MoneyToolbar
              {...view}
              open={dialogs.open}
              tab={tab}
              filters={filters}
              togglePrivacy={togglePrivacy}
              setMonth={setMonth}
              navigation={navigation}
            />
          ) : (
            <>
              <PageHeader title="Money" />
              {navigation}
            </>
          )}
        </div>
        {summary.isPending && (
          <Group role="status">
            <Loader size="sm" />
            Loading money…
          </Group>
        )}
        {summary.error && (
          <LoadError
            title="Could not load money summary"
            message={maskMoneyText(summary.error.message, d?.currency ?? "BDT", hidden)}
            onRetry={() => summary.refetch()}
          />
        )}
        {view && (
          <>
            <Tabs.Panel value="overview">
              <MoneyOverview {...view} open={dialogs.open} showUnassigned={filters.showUnassigned} />
            </Tabs.Panel>
            <Tabs.Panel value="transactions">
              <Transactions {...view} filters={filters} />
            </Tabs.Panel>
            <Tabs.Panel value="bills">
              <Bills {...view} open={dialogs.open} />
            </Tabs.Panel>
            <Tabs.Panel value="people">
              <People {...view} open={dialogs.open} />
            </Tabs.Panel>
            <Tabs.Panel value="accounts">
              <Accounts {...view} open={dialogs.open} />
            </Tabs.Panel>
          </>
        )}
      </Tabs>
      {view && <MoneyDialogs {...view} {...dialogs} />}
    </div>
  );
}
