import Anthropic from "@anthropic-ai/sdk";
import { aiFetch } from "../core/guard.ts";
import type { Bar, Proposal } from "../core/types.ts";
import type { SeatBudget } from "./seats.ts";

/**
 * Ivan, the case against. Before an alert goes out he is shown the plan and the recent bars and asked
 * for the strongest reason not to take it. Advisory only: his verdict goes on the alert and in the
 * ledger, and never stops one. Without a key, or if the call fails, the alert goes out without him.
 * When he answers but the answer is cut off or unreadable, the verdict is "missing": it goes on the
 * alert and in the ledger as a gap, so it is never mistaken for a verdict or silently dropped.
 */
export interface CaseAgainst {
  verdict: "ok" | "caution" | "veto" | "missing";
  case: string;
}

/** A gap where Ivan's verdict should be, with the reason in plain words. */
const missing = (why: string): CaseAgainst => ({ verdict: "missing", case: why });

export interface IvanOptions {
  apiKey: string | undefined;
  model: string;
  /** For tests: stands in for the API call. */
  create?: (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;
  /** The AI seats' monthly budget (agents/seats.ts): Ivan is one of the ten and spends from it. */
  budget?: SeatBudget;
}

const SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["ok", "caution", "veto"] },
    case: { type: "string" },
  },
  required: ["verdict", "case"],
  additionalProperties: false,
};

const SYSTEM = `You review paper day-trade plans for a small trading desk before they reach the trader's phone.
Make the strongest honest case against the plan you are given, using only the numbers provided.
Look for: a stop too tight or too loose for the stock's daily range, a target the stock rarely reaches in a day,
an extended move likely to fade, gap risk, thin volume, or a plan that fights the market's trend.
Answer "ok" when you find nothing material, "caution" when there is a real concern, and "veto" only when the plan is clearly flawed.
Write the case in one or two plain sentences, under 240 characters.`;

export function describePlan(p: Proposal, bars: readonly Bar[], market: string | null): string {
  const recent = bars
    .slice(-15)
    .map((b) => `${b.date} o${b.open} h${b.high} l${b.low} c${b.close} v${b.volume}`)
    .join("\n");
  const entry =
    p.anchor === "open" ? "at the open" : `between ${p.entryLow.toFixed(2)} and ${p.entryHigh.toFixed(2)}`;
  return [
    `Plan: ${p.side === "long" ? "buy" : "sell short"} ${p.symbol} ${entry}, stop ${p.stop.toFixed(2)}, targets ${p.target1.toFixed(2)} and ${p.target2.toFixed(2)}, out the same afternoon.`,
    `Setup: ${p.why}. ATR ${p.atr.toFixed(2)}, last close ${p.lastClose.toFixed(2)}, average volume ${Math.round(p.avgVolume)}.`,
    market ? `Market: ${market}.` : "Market: not checked.",
    "Recent daily bars (date open high low close volume):",
    recent,
  ].join("\n");
}

export async function caseAgainst(
  p: Proposal,
  bars: readonly Bar[],
  market: string | null,
  opts: IvanOptions,
): Promise<CaseAgainst | null> {
  if (!opts.apiKey && !opts.create) return null;
  if (opts.budget && !opts.budget.allowed()) return null;
  const call =
    opts.create ??
    ((params: Anthropic.MessageCreateParamsNonStreaming) =>
      new Anthropic({ apiKey: opts.apiKey, fetch: aiFetch, maxRetries: 1, timeout: 60_000 }).messages.create(
        params,
      ));
  // His question and answer are kept in the ledger, as every other seat's are.
  const create = opts.budget?.keeping?.(call) ?? call;
  try {
    const response = await create({
      model: opts.model,
      max_tokens: 2000,
      system: SYSTEM,
      // A two-sentence JSON answer: low effort keeps it short and cheap.
      output_config: { effort: "low", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: describePlan(p, bars, market) }],
    });
    opts.budget?.record(response.usage);
    if (response.stop_reason === "refusal") return missing("he declined to answer");
    // Half a JSON answer can still parse into a verdict; never read it as one.
    if (response.stop_reason === "max_tokens") return missing("his answer was cut off");
    const text = response.content.find((b) => b.type === "text");
    if (text?.type !== "text") return missing("his answer was empty");
    let parsed: Partial<CaseAgainst>;
    try {
      parsed = JSON.parse(text.text) as Partial<CaseAgainst>;
    } catch {
      return missing("his answer was not readable");
    }
    if (!["ok", "caution", "veto"].includes(parsed.verdict ?? "") || typeof parsed.case !== "string")
      return missing("his answer was not readable");
    return { verdict: parsed.verdict as CaseAgainst["verdict"], case: parsed.case.slice(0, 300).trim() };
  } catch (error) {
    // The call itself failed (key, model, outage): saved for the Chief's health check.
    opts.budget?.failed?.(error);
    return null;
  }
}

/** One line for the alert. */
export function caseLine(c: CaseAgainst): string {
  if (c.verdict === "missing") return `CASE AGAINST (Ivan, advisory): no verdict this time (${c.case}).`;
  const word = { ok: "nothing material", caution: "caution", veto: "would pass on it" }[c.verdict];
  return `CASE AGAINST (Ivan, advisory): ${word}. ${c.case}`;
}
