// Rules you write in plain English, in a checked form the lab can test. The form is a fixed menu of
// comparisons (prices, averages, highs and lows, RSI, ATR, volume, % change), never code: an AI turns
// your words into this form (agents/ruleWriter.ts), parseRule checks every field, and only then does the
// lab replay it. A rule here never alerts on its own: it goes through the lab like any other strategy.

import { recipeId } from "../core/config.ts";
import type {
  Bar,
  CustomRule,
  Genes,
  Recipe,
  RuleCondition,
  RuleExpr,
  RuleSeries,
  Side,
} from "../core/types.ts";
import { atr } from "./indicators.ts";
import { type Idea, levels } from "./levels.ts";
import { BASE_GENES } from "./library.ts";

export const RULE_LIMITS = { conditions: 6, n: 250, ago: 10, holdDays: 10 } as const;
const SERIES: readonly RuleSeries[] = ["open", "high", "low", "close", "volume"];

/** A rule as the rule writer hands it over: the conditions, the side and the trade settings. */
export interface RuleDraft {
  side: Side;
  conditions: RuleCondition[];
  holdDays: number;
  stopAtr: number;
  target1R: number;
  /** The rule in one plain sentence, as understood: sent back to you so you can check it. */
  summary: string;
}

const isInt = (x: unknown, lo: number, hi: number): x is number =>
  typeof x === "number" && Number.isInteger(x) && x >= lo && x <= hi;
const isNum = (x: unknown, lo: number, hi: number): x is number =>
  typeof x === "number" && Number.isFinite(x) && x >= lo && x <= hi;

function parseExpr(raw: unknown, where: string): RuleExpr | string {
  if (!raw || typeof raw !== "object") return `${where} is missing`;
  const e = raw as Record<string, unknown>;
  const ago = e.ago ?? 0;
  if (!isInt(ago, 0, RULE_LIMITS.ago)) return `${where}: "ago" must be 0 to ${RULE_LIMITS.ago}`;
  const of = e.of as RuleSeries;
  const n = e.n;
  switch (e.kind) {
    case "number":
      return isNum(e.value, -1e7, 1e7) ? { kind: "number", value: e.value } : `${where}: needs a number`;
    case "value":
      return SERIES.includes(of) ? { kind: "value", of, ago } : `${where}: unknown price series`;
    case "sma":
    case "ema":
    case "highest":
    case "lowest":
      if (!SERIES.includes(of)) return `${where}: unknown price series`;
      if (!isInt(n, 1, RULE_LIMITS.n)) return `${where}: the length must be 1 to ${RULE_LIMITS.n} days`;
      return { kind: e.kind, of, n, ago };
    case "rsi":
    case "atr":
    case "change":
      if (!isInt(n, e.kind === "change" ? 1 : 2, RULE_LIMITS.n))
        return `${where}: the length must be 2 to ${RULE_LIMITS.n} days`;
      return { kind: e.kind, n, ago };
    default:
      return `${where}: unknown kind "${String(e.kind)}"`;
  }
}

/** Checks a draft field by field. Returns the rule, or what is wrong with it in plain words. */
export function parseRule(raw: unknown): RuleDraft | string {
  if (!raw || typeof raw !== "object") return "no rule";
  const r = raw as Record<string, unknown>;
  if (r.side !== "long" && r.side !== "short") return 'the side must be "long" or "short"';
  if (!Array.isArray(r.conditions) || r.conditions.length === 0) return "the rule has no conditions";
  if (r.conditions.length > RULE_LIMITS.conditions)
    return `at most ${RULE_LIMITS.conditions} conditions (this has ${r.conditions.length})`;
  const conditions: RuleCondition[] = [];
  for (const [k, c] of (r.conditions as unknown[]).entries()) {
    const cond = (c ?? {}) as Record<string, unknown>;
    const where = `condition ${k + 1}`;
    if (cond.op !== "above" && cond.op !== "below") return `${where}: must be "above" or "below"`;
    const left = parseExpr(cond.left, `${where}, left side`);
    if (typeof left === "string") return left;
    const right = parseExpr(cond.right, `${where}, right side`);
    if (typeof right === "string") return right;
    if (left.kind === "number" && right.kind === "number") return `${where} compares two fixed numbers`;
    const times = cond.times ?? 1;
    if (!isNum(times, 0.01, 100)) return `${where}: "times" must be 0.01 to 100`;
    conditions.push({ left, op: cond.op, right, ...(times === 1 ? {} : { times }) });
  }
  const holdDays = r.holdDays ?? 1;
  if (!isInt(holdDays, 1, RULE_LIMITS.holdDays))
    return `the hold must be 1 to ${RULE_LIMITS.holdDays} sessions`;
  const stopAtr = r.stopAtr ?? 1;
  if (!isNum(stopAtr, 0.25, 4)) return "the stop must be 0.25 to 4 ATRs";
  const target1R = r.target1R ?? 2;
  if (!isNum(target1R, 0.5, 6)) return "the first target must be 0.5 to 6 times the risk";
  const summary = typeof r.summary === "string" ? r.summary.slice(0, 300) : "";
  return { side: r.side, conditions, holdDays, stopAtr, target1R, summary };
}

/** Bars one expression reads, back from the last bar. */
function reach(e: RuleExpr): number {
  const ago = "ago" in e ? (e.ago ?? 0) : 0;
  if (e.kind === "number" || e.kind === "value") return ago + 1;
  if (e.kind === "ema" || e.kind === "rsi" || e.kind === "atr") return ago + e.n * 3 + 1;
  return ago + e.n + 1;
}

/** Bars a custom rule needs before it can fire. */
export function ruleNeed(rule: CustomRule): number {
  return Math.max(21, ...rule.conditions.flatMap((c) => [reach(c.left), reach(c.right)])) + 1;
}

const pick = (b: Bar, of: RuleSeries) => b[of];

function emaOf(xs: readonly number[], n: number): number {
  const k = 2 / (n + 1);
  let v = xs[0] as number;
  for (let i = 1; i < xs.length; i++) v = (xs[i] as number) * k + v * (1 - k);
  return v;
}

function rsiOf(closes: readonly number[], n: number): number {
  let gain = 0;
  let loss = 0;
  for (let i = 1; i < closes.length; i++) {
    const d = (closes[i] as number) - (closes[i - 1] as number);
    const g = Math.max(d, 0);
    const l = Math.max(-d, 0);
    if (i <= n) {
      gain += g / n;
      loss += l / n;
    } else {
      gain = (gain * (n - 1) + g) / n;
      loss = (loss * (n - 1) + l) / n;
    }
  }
  return loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
}

/** One expression's value on `bars` (oldest first), or null when there are too few bars. */
export function evalExpr(e: RuleExpr, bars: readonly Bar[]): number | null {
  if (e.kind === "number") return e.value;
  const end = bars.length - 1 - (e.ago ?? 0);
  if (end < 0) return null;
  const at = bars[end] as Bar;
  switch (e.kind) {
    case "value":
      return pick(at, e.of);
    case "sma": {
      if (end + 1 < e.n) return null;
      let s = 0;
      for (let i = end - e.n + 1; i <= end; i++) s += pick(bars[i] as Bar, e.of);
      return s / e.n;
    }
    case "ema": {
      const from = Math.max(0, end + 1 - e.n * 3);
      if (end + 1 - from < e.n) return null;
      return emaOf(
        bars.slice(from, end + 1).map((b) => pick(b, e.of)),
        e.n,
      );
    }
    case "highest":
    case "lowest": {
      if (end < e.n) return null;
      const xs = bars.slice(end - e.n, end).map((b) => pick(b, e.of));
      return e.kind === "highest" ? Math.max(...xs) : Math.min(...xs);
    }
    case "rsi": {
      const from = Math.max(0, end - e.n * 3);
      if (end - from < e.n) return null;
      return rsiOf(
        bars.slice(from, end + 1).map((b) => b.close),
        e.n,
      );
    }
    case "atr": {
      const from = Math.max(0, end - e.n * 3);
      return atr(bars.slice(from, end + 1), e.n);
    }
    case "change": {
      if (end < e.n) return null;
      const before = (bars[end - e.n] as Bar).close;
      return before > 0 ? (at.close / before - 1) * 100 : null;
    }
  }
}

/** Do all of a rule's conditions hold on the last bar? */
export function ruleFires(rule: CustomRule, bars: readonly Bar[]): boolean {
  for (const c of rule.conditions) {
    const a = evalExpr(c.left, bars);
    const b = evalExpr(c.right, bars);
    if (a === null || b === null) return false;
    const rhs = b * (c.times ?? 1);
    if (c.op === "above" ? !(a > rhs) : !(a < rhs)) return false;
  }
  return true;
}

/** The custom rule as a setup: the trade levels come from the recipe's genes, as for every setup. */
export function customSetup(symbol: string, bars: readonly Bar[], recipe: Recipe): Idea | null {
  const g = recipe.genes;
  if (!g.rule) return null;
  const need = ruleNeed(g.rule);
  if (bars.length < need) return null;
  const window = bars.slice(-need - 30);
  const last = window.at(-1) as Bar;
  if (!(last.close > 0)) return null;
  const avgVolume = window.slice(-20).reduce((a, b) => a + b.volume, 0) / 20;
  if (!symbol.includes("/") && (last.close < g.minPrice || avgVolume < g.minAvgVolume)) return null;
  if (!ruleFires(g.rule, window)) return null;
  const range = atr(window, g.atrPeriod);
  if (range === null || !(range > 0)) return null;
  return levels(symbol, recipe, last, range, avgVolume, 1, { why: `your rule: ${recipe.description}` });
}

/** A checked rule as a lab recipe. The name carries a short number so you can refer to it. */
export function customRecipe(draft: RuleDraft, num: number, prefix = "my-rule"): Recipe {
  const genes: Genes = {
    ...BASE_GENES,
    setup: "custom",
    side: draft.side,
    stopAtr: draft.stopAtr,
    target1R: draft.target1R,
    target2R: Math.max(draft.target1R + 1, BASE_GENES.target2R),
    ...(draft.holdDays > 1 ? { holdDays: draft.holdDays } : {}),
    rule: { conditions: draft.conditions },
  };
  const name = `${prefix}-${num}-${draft.side}`;
  return {
    id: recipeId(name, genes),
    name,
    agent: "lab",
    status: "challenger",
    horizon: "day",
    description: draft.summary || `custom rule ${num}`,
    genes,
  };
}
