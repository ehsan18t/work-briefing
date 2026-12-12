import { useInvalidateMoney } from "../../../components/money/hooks/useInvalidateMoney";
import { maskMoneyText } from "../../../components/money/MoneyModals";

export function useMoneyFeedback(currency: string, hidden: boolean) {
  const invalidate = useInvalidateMoney();
  const errText = (error: Error) => maskMoneyText(error.message, currency, hidden);
  return { invalidate, errText };
}
