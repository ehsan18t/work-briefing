// Match the Worker's major-unit ceiling without rounding a draft into a different payment.
export function paymentAmount(value: number | string): number | null {
  const amount = Number(value);
  return amount >= 0.01 && amount <= 1_000_000_000 && /^\d*(?:\.\d{0,2})?$/.test(String(value)) ? amount : null;
}
