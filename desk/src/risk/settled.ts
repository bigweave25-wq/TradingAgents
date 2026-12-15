/**
 * Same-day trades in a cash account: buying with money from a sale that hasn't settled yet (T+1) and
 * selling the same day is a good-faith violation. The desk's sizing already never reuses the day's
 * proceeds (today's alerts stay counted against cash all day); this line tells you how much settled
 * cash the ticket needs so you can check it yourself before you place it.
 */
export function settledCashLine(shares: number, farEntry: number): string | null {
  if (!(shares > 0) || !(farEntry > 0)) return null;
  const need = Math.ceil(shares * farEntry);
  return `💵 Settled cash: needs about $${need.toLocaleString("en-US")} of settled cash. Don't use money from a sale that hasn't settled: buying with it and selling today is a good-faith violation.`;
}
