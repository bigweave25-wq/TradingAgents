/**
 * Every idea belongs to one bucket, read from its recipe id:
 * - "core": the morning plans of the champion recipes. Only these count toward the money gate.
 * - "intraday": the same champion rules, spotted during the session on today's bars so far. They keep
 *   their own record until it shows they work: the backtests never tested entries taken mid-session.
 * - "moonshot": Reddit buzz and short interest. High risk, small size, their own record, never in the gate.
 * - "crypto": the champion rules on crypto pairs' UTC days. Their own record, outside the stock account.
 * - "futures": futures and commodities, through ETF stand-ins. Their own record, outside the stock account.
 */
export type Bucket = "core" | "intraday" | "moonshot" | "crypto" | "futures";

/** Added to a champion's recipe id for the ideas it makes on futures stand-ins. */
export const FUTURES_SUFFIX = "~futures";

/** Added to a champion's recipe id for the ideas it makes on crypto. */
export const CRYPTO_SUFFIX = "~crypto";

/** Added to a champion's recipe id for the ideas it makes during the session. */
export const INTRADAY_SUFFIX = "~intraday";

/** The moonshot recipe's name, so its ids read `moonshot@hash` (and `moonshot@hash~intraday`). */
export const MOONSHOT_NAME = "moonshot";

/** The bucket of a recipe id, or of a proposal id (`basedOn:symbol:recipeId`). */
export function bucketOf(id: string): Bucket {
  const recipeId = id.split(":").slice(2).join(":") || id;
  // A moonshot stays a moonshot even when it was spotted during the session.
  if (recipeId.startsWith(`${MOONSHOT_NAME}@`)) return "moonshot";
  if (recipeId.endsWith(CRYPTO_SUFFIX)) return "crypto";
  if (recipeId.endsWith(FUTURES_SUFFIX)) return "futures";
  if (recipeId.endsWith(INTRADAY_SUFFIX)) return "intraday";
  return "core";
}

export const BUCKET_LABEL: Readonly<Record<Bucket, string>> = {
  core: "Morning plans",
  intraday: "Intraday ideas",
  moonshot: "Moonshots (high risk)",
  crypto: "Crypto (own record)",
  futures: "Futures and commodities (ETF stand-ins)",
};

/** Whether an idea was spotted during the session (its entry can only count from the alert's time on). */
export function spottedIntraday(id: string): boolean {
  return id.endsWith(INTRADAY_SUFFIX);
}
