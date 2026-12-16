import type Anthropic from "@anthropic-ai/sdk";
import { parseRule, RULE_LIMITS, type RuleDraft } from "../engine/customRule.ts";
import type { CreateFn, SeatBudget } from "./seats.ts";

/**
 * The rule writer: turns a trading rule you texted in plain English into the checked form the lab can
 * test (engine/customRule.ts). Code decides, AI only writes: what comes back is checked field by field
 * before anything uses it, and the lab alone judges the rule. Off without the AI key or over the budget.
 */

export const EXPR_SCHEMA = {
  type: "object",
  properties: {
    kind: {
      type: "string",
      enum: ["value", "sma", "ema", "highest", "lowest", "rsi", "atr", "change", "number"],
    },
    of: { type: ["string", "null"], enum: ["open", "high", "low", "close", "volume", null] },
    n: { type: ["integer", "null"] },
    ago: { type: ["integer", "null"] },
    value: { type: ["number", "null"] },
  },
  required: ["kind", "of", "n", "ago", "value"],
  additionalProperties: false,
};

const SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    problem: { type: ["string", "null"] },
    side: { type: "string", enum: ["long", "short"] },
    conditions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          left: EXPR_SCHEMA,
          op: { type: "string", enum: ["above", "below"] },
          right: EXPR_SCHEMA,
          times: { type: ["number", "null"] },
        },
        required: ["left", "op", "right", "times"],
        additionalProperties: false,
      },
    },
    holdDays: { type: ["integer", "null"] },
    stopAtr: { type: ["number", "null"] },
    target1R: { type: ["number", "null"] },
    summary: { type: "string" },
  },
  required: ["ok", "problem", "side", "conditions", "holdDays", "stopAtr", "target1R", "summary"],
  additionalProperties: false,
};

/** The rule form, in words: shared with the strategy swarm (agents/swarm.ts). */
export const RULE_FORM = `The rule is checked on daily bars at the close; the trade is planned for the next session.
Each condition compares two expressions: left is "above" or "below" right, with right optionally multiplied by "times".
Expressions (each on the bar "ago" sessions before the last bar; ago 0 is the last bar, up to ${RULE_LIMITS.ago}):
- value: that bar's open, high, low, close or volume ("of").
- sma / ema: the n-day simple / exponential average of "of", ending on that bar.
- highest / lowest: the highest / lowest "of" over the n bars BEFORE that bar (so "close above highest high of 20" is a new 20-day high).
- rsi: n-day RSI of the close. atr: n-day average true range. change: % change in the close over n days (5 means +5%).
- number: a fixed value.
Lengths n are whole days from 1 to ${RULE_LIMITS.n}. At most ${RULE_LIMITS.conditions} conditions; all must hold.
side: "long" to buy, "short" to sell short. holdDays: sessions to hold (1 = day trade, up to ${RULE_LIMITS.holdDays}); null for the default 1.
stopAtr: stop distance in ATRs (0.25 to 4), null for 1. target1R: first target as a multiple of the risk (0.5 to 6), null for 2.
Set unused fields to null.`;

const SYSTEM = `You turn a stock trading rule written in plain English into a structured rule for a paper-trading desk's backtester.
${RULE_FORM}
Use only what the rule says; do not add conditions of your own.
If the rule needs anything else (news, earnings, fundamentals, intraday bars, options, other stocks, or a time of day), set ok to false, explain in "problem" in one plain sentence what can't be tested, and leave conditions empty.
"summary" restates the rule as understood, in one plain sentence a beginner can check.`;

export interface WrittenRule {
  draft: RuleDraft | null;
  /** Why there is no rule, in plain words. */
  problem: string | null;
}

/** Drops the nulls the schema needs, so parseRule sees only the fields that were set. */
export function clean(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(clean);
  if (x && typeof x === "object")
    return Object.fromEntries(
      Object.entries(x)
        .filter(([, v]) => v !== null)
        .map(([k, v]) => [k, clean(v)]),
    );
  return x;
}

export async function writeRule(
  text: string,
  opts: { create: CreateFn | null; model: string; budget: SeatBudget },
): Promise<WrittenRule> {
  if (!opts.create)
    return { draft: null, problem: "the AI key (ANTHROPIC_API_KEY) isn't set, so I can't read rules" };
  if (!opts.budget.allowed())
    return { draft: null, problem: "the AI budget for this month is spent; send it again next month" };
  let response: Anthropic.Message;
  try {
    response = await opts.create({
      model: opts.model,
      max_tokens: 4000,
      system: SYSTEM,
      // Reading one rule into a checked form: medium, the model's default, set so it stays put.
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: text.slice(0, 1000) }],
    });
  } catch (error) {
    opts.budget.failed?.(error);
    return { draft: null, problem: "the AI call failed; send it again later" };
  }
  opts.budget.record(response.usage);
  if (response.stop_reason === "refusal")
    return { draft: null, problem: "the AI declined to read that rule" };
  const block = response.content.find((b) => b.type === "text");
  if (block?.type !== "text") return { draft: null, problem: "the AI sent no rule back" };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(block.text) as Record<string, unknown>;
  } catch {
    return { draft: null, problem: "the AI's answer wasn't readable" };
  }
  if (raw.ok === false)
    return {
      draft: null,
      problem: String(raw.problem ?? "that rule can't be tested on daily prices").slice(0, 300),
    };
  const draft = parseRule(clean(raw));
  return typeof draft === "string"
    ? { draft: null, problem: `the rule as read didn't check out (${draft})` }
    : { draft, problem: null };
}
