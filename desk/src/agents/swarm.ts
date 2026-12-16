import type Anthropic from "@anthropic-ai/sdk";
import { parseRule, type RuleDraft } from "../engine/customRule.ts";
import type { TriedRule } from "../flow/rules.ts";
import { clean, EXPR_SCHEMA, RULE_FORM } from "./ruleWriter.ts";
import type { CreateFn, SeatBudget } from "./seats.ts";

/**
 * The strategy swarm: each night the AI drafts a batch of new rules in the checked rule form, shown the
 * recent drafts and how the lab judged them so it doesn't repeat itself. Code decides, AI only writes:
 * every draft is checked field by field, the lab alone judges, and a rule that passes only joins the
 * lab's next full retest (once a quarter) and, if it survives, the council. Off unless ai.swarm.enabled is true; it has its own monthly limit.
 */

const DRAFT = {
  type: "object",
  properties: {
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
  required: ["side", "conditions", "holdDays", "stopAtr", "target1R", "summary"],
  additionalProperties: false,
};

const SCHEMA = {
  type: "object",
  properties: { rules: { type: "array", items: DRAFT } },
  required: ["rules"],
  additionalProperties: false,
};

const SYSTEM = `You draft new stock trading rules for a paper-trading desk's strategy lab, which backtests each with harsh costs, out-of-sample years, a luck filter and a buy-and-hold SPY comparison.
${RULE_FORM}
Draft rules with a plausible reason to work (trend, momentum, mean reversion, volatility contraction, volume confirmation), simple enough to be robust: two to four conditions is best.
Do not repeat or lightly reword a rule already tried; learn from why earlier drafts failed.
"summary" says the rule in one plain sentence a beginner can follow.`;

export async function draftRules(
  tried: readonly TriedRule[],
  count: number,
  opts: { create: CreateFn | null; model: string; budget: SeatBudget },
): Promise<RuleDraft[]> {
  if (!opts.create || !opts.budget.allowed()) return [];
  const history = tried.length
    ? tried
        .slice(-40)
        .map((t) => `- ${t.verdict.toUpperCase()}: ${t.summary} (${t.why})`)
        .join("\n")
    : "None yet.";
  let response: Anthropic.Message;
  try {
    response = await opts.create({
      model: opts.model,
      max_tokens: 16_000,
      system: SYSTEM,
      // Drafting several rules: medium, the model's default, set so it stays put.
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: `Rules tried so far:\n${history}\n\nDraft ${count} new rules.` }],
    });
  } catch (error) {
    opts.budget.failed?.(error);
    return [];
  }
  opts.budget.record(response.usage);
  const block = response.content.find((b) => b.type === "text");
  if (block?.type !== "text" || response.stop_reason === "refusal") return [];
  let raw: { rules?: unknown[] };
  try {
    raw = JSON.parse(block.text) as { rules?: unknown[] };
  } catch {
    return [];
  }
  const seen = new Set(tried.map((t) => t.summary.toLowerCase()));
  const out: RuleDraft[] = [];
  for (const r of raw.rules ?? []) {
    const d = parseRule(clean(r));
    if (typeof d === "string" || seen.has(d.summary.toLowerCase())) continue;
    seen.add(d.summary.toLowerCase());
    out.push(d);
    if (out.length >= count) break;
  }
  return out;
}
