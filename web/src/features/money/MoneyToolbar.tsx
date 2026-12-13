import { ActionIcon, Button, Group, Menu, Text, Tooltip, useMatches } from "@mantine/core";
import {
  IconArrowLeft,
  IconArrowRight,
  IconCalculator,
  IconCashBanknotePlus,
  IconDots,
  IconDownload,
  IconEye,
  IconEyeOff,
} from "@tabler/icons-react";
import type { ReactNode } from "react";
import { ConfirmDialog } from "../../design-system/composites/dialogs/ConfirmDialog";
import { PageHeader } from "../../design-system/composites/layout/PageHeader";
import { useExport } from "./hooks/useExport";
import { shiftMonth } from "./hooks/useMoneyPage";
import styles from "./Money.module.css";
import type { Filters, MoneyView, OpenDialog } from "./types/money";
export function MoneyToolbar({
  data: d,
  hidden,
  open,
  tab,
  filters,
  togglePrivacy,
  setMonth,
  navigation,
}: MoneyView & {
  navigation: ReactNode;
  open: OpenDialog;
  tab: string;
  filters: Filters;
  togglePrivacy: () => void;
  setMonth: (month: string) => void;
}) {
  const { confirmation, exporting, handleExportCsv } = useExport({ data: d, hidden }, filters, tab);
  const compact = useMatches({ base: true, sm: false });
  const PrivacyIcon = hidden ? IconEye : IconEyeOff;
  const privacyLabel = `${hidden ? "Show" : "Hide"} amounts, percentages, plan titles and goal names`;
  const privacyNote = "Transaction text and form entries may remain visible.";
  const privacy = (
    <Tooltip label={`${privacyLabel}. ${privacyNote}`} multiline className="tw:max-w-60">
      <ActionIcon
        variant={compact ? "subtle" : "light"}
        onClick={togglePrivacy}
        aria-label={privacyLabel}
        aria-description={privacyNote}
      >
        <PrivacyIcon size={18} stroke={1.8} aria-hidden />
      </ActionIcon>
    </Tooltip>
  );
  const checkAffordability = () => open({ kind: "afford" });
  const logTransaction = () => open({ kind: "log" });
  const calculatorIcon = <IconCalculator size={18} stroke={1.8} aria-hidden />;
  const downloadIcon = <IconDownload size={18} stroke={1.8} aria-hidden />;
  const logIcon = <IconCashBanknotePlus size={compact ? 21 : 18} stroke={1.8} aria-hidden />;
  return (
    <>
      <div className={styles.toolbar}>
        <PageHeader
          title="Money"
          action={
            <Group gap={4} wrap="nowrap">
              <ActionIcon
                variant="subtle"
                aria-label="Previous month"
                onClick={() => setMonth(shiftMonth(d.month, -1))}
              >
                <IconArrowLeft size={16} />
              </ActionIcon>
              <Text fw={600} className="tw:tabular-nums">
                {d.month}
              </Text>
              <ActionIcon variant="subtle" aria-label="Next month" onClick={() => setMonth(shiftMonth(d.month, 1))}>
                <IconArrowRight size={16} />
              </ActionIcon>
              {compact && privacy}
            </Group>
          }
        />
        {compact && navigation}
        <Group gap="xs" wrap="nowrap">
          {compact ? (
            <>
              <Tooltip label="Log transaction">
                <ActionIcon variant="filled" aria-label="Log transaction" onClick={logTransaction}>
                  {logIcon}
                </ActionIcon>
              </Tooltip>
              <Menu position="bottom-end" width={200}>
                <Menu.Target>
                  <ActionIcon variant="light" aria-label="More money actions" loading={exporting}>
                    <IconDots size={19} />
                  </ActionIcon>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Item leftSection={calculatorIcon} onClick={checkAffordability}>
                    Can I afford?
                  </Menu.Item>
                  <Menu.Item leftSection={downloadIcon} onClick={handleExportCsv}>
                    Export CSV
                  </Menu.Item>
                </Menu.Dropdown>
              </Menu>
            </>
          ) : (
            <>
              {privacy}
              <Button variant="light" leftSection={calculatorIcon} onClick={checkAffordability}>
                Can I afford?
              </Button>
              <Button variant="default" leftSection={downloadIcon} loading={exporting} onClick={handleExportCsv}>
                Export CSV
              </Button>
              <Button leftSection={logIcon} onClick={logTransaction}>
                Log transaction
              </Button>
            </>
          )}
        </Group>
      </div>
      {!compact && navigation}
      {confirmation && <ConfirmDialog {...confirmation} />}
    </>
  );
}
