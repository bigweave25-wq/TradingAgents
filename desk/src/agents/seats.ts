import Anthropic from "@anthropic-ai/sdk";
import { MOONSHOT_NAME } from "../core/buckets.ts";
import type { Ledger } from "../core/db.ts";
import { aiFetch } from "../core/guard.ts";
import type { AiSettings } from "../core/types.ts";

/**
 * The desk's ten AI seats: six strategy specialists, Ivan, the Chief, the rule writer and the strategy
 * swarm (off until switched on). House rule, as in Life City:
 * code decides, AI only writes and votes. Each specialist owns a book of strategies by style and hold
 * length (ownerOf below), with the league's cheap code-bot challengers bred underneath it. Before alerts
 * go out the specialists debate them and vote; the votes are shown on the alert and scored against how
 * the ideas did (flow/debate.ts), but they never size, approve, veto, promote, retire or trade.
 *
 * All ten are off without ANTHROPIC_API_KEY, and the desk runs the same without them. With the key,
 * every call is priced from its token counts and added to the month's spend in the ledger; once the
 * month reaches `monthlyBudgetUsd` they stay quiet until the next month, and once a day reaches
 * `dailyBudgetUsd` (default $20) they stay quiet until the next day (UTC). The phone gets one warning
 * when the month passes 50% of its budget and one when it passes 80%.
 *
 * Each call's exact question and answer are kept in the ledger for KEEP_ANSWERS_DAYS, so what a seat said
 * can be checked against results later. That is a record only: nothing on the desk reads it to decide.
 */
export type SeatName =
  | "chief"
  | "ivan"
  | "dayLong"
  | "dayShort"
  | "twoDay"
  | "threeDay"
  | "week"
  | "moonshot"
  | "rules"
  | "swarm";

export interface Seat {
  title: string;
  job: string;
  /** When it speaks. */
  when: string;
  /** For the cost estimate: calls a month, and average tokens in and out per call (thinking included). */
  callsPerMonth: number;
  inTokens: number;
  outTokens: number;
  /** A specialist's strategies, in words. */
  book?: string;
}

/**
 * A specialist: one vote per debate, and debates happen only when code-filtered alerts are going out, at
 * most once in each of four windows a day (pre-market list, after the open, afternoon, after the close).
 * About two a trading day is typical: some 44 a month, plus a weekly book note.
 */
const specialist = (title: string, book: string): Seat => ({
  title,
  job: `owns ${book}; debates and votes on each batch of alerts, and writes a weekly note on its book and the challengers trying to beat it`,
  when: "each debate (pre-market, after the open, afternoon, after the close), and Saturdays",
  callsPerMonth: 48,
  inTokens: 3_000,
  outTokens: 850,
  book,
});

export const SEATS: Record<SeatName, Seat> = {
  chief: {
    title: "Helm, the Captain",
    job: "moderates: tallies each debate, writes the evening recap and the weekly memo (health, gate, votes, league, your taps)",
    when: "after the close, and Saturdays",
    callsPerMonth: 25,
    inTokens: 3_400,
    outTokens: 1_400,
  },
  ivan: {
    title: "Ivan, the case against",
    job: "the strongest reason not to take each alert, on the alert and in the debate",
    when: "each alert",
    callsPerMonth: 120,
    inTokens: 2_000,
    outTokens: 1_200,
  },
  dayLong: specialist("Rico, day-trade longs", "the day-trade long breakouts"),
  dayShort: specialist("Sasha, day-trade shorts", "the day-trade short breakdowns"),
  twoDay: specialist("Duo, 2-day swings", "the 2-session holds"),
  threeDay: specialist("Tre, 3-day swings", "the 3-session holds, long and short"),
  week: specialist("Wes, week-long swings", "the holds of 4 sessions or more"),
  moonshot: specialist("Mo, moonshots", "the high-risk moonshot list"),
  rules: {
    title: "The rule writer",
    job: "turns the trading rules you text in plain English (/rule) into the checked form the lab tests; never judges them",
    when: "each /rule you send, tested that night",
    callsPerMonth: 10,
    inTokens: 1_500,
    outTokens: 1_500,
  },
  swarm: {
    title: "The strategy swarm",
    job: "drafts new trading rules each night for the lab to test, learning from the ones that failed; never judges them (off until switched on)",
    when: "nightly, when ai.swarm.enabled is true",
    callsPerMonth: 30,
    inTokens: 6_000,
    outTokens: 12_000,
  },
};

/** The six specialists, in debate order. */
export const SPECIALISTS = ["dayLong", "dayShort", "twoDay", "threeDay", "week", "moonshot"] as const;
export type Specialist = (typeof SPECIALISTS)[number];

/** Which specialist owns a recipe: moonshots, then by hold length, then day trades by side. */
export function ownerOf(recipe: {
  name: string;
  genes: { side: "long" | "short"; holdDays?: number };
}): Specialist {
  if (recipe.name === MOONSHOT_NAME) return "moonshot";
  const hold = recipe.genes.holdDays ?? 1;
  if (hold >= 4) return "week";
  if (hold === 3) return "threeDay";
  if (hold === 2) return "twoDay";
  return recipe.genes.side === "long" ? "dayLong" : "dayShort";
}

export const SEAT_NAMES = Object.keys(SEATS) as SeatName[];

/** Defaults when desk.json has no "ai" block. Prices are dollars per million tokens. */
export const AI_DEFAULTS: AiSettings = {
  model: "claude-opus-5-5",
  monthlyBudgetUsd: 500,
  dailyBudgetUsd: 20,
  prices: { inputPerMTok: 4, outputPerMTok: 20 },
};

export function aiSettings(config: { ai?: AiSettings; caseAgainst?: { model: string } }): AiSettings {
  return { ...AI_DEFAULTS, ...(config.caseAgainst ? { model: config.caseAgainst.model } : {}), ...config.ai };
}

/** What all ten seats would cost in a month at these prices, by seat, in dollars. */
export function estimateMonthly(settings: AiSettings): { total: number; bySeat: Record<SeatName, number> } {
  const bySeat = {} as Record<SeatName, number>;
  let total = 0;
  for (const name of SEAT_NAMES) {
    const s = SEATS[name];
    const off = name === "swarm" && settings.swarm?.enabled !== true;
    const cost = off ? 0 : s.callsPerMonth * callCost(s.inTokens, s.outTokens, settings);
    bySeat[name] = Math.round(cost * 100) / 100;
    total += cost;
  }
  return { total: Math.round(total * 100) / 100, bySeat };
}

function callCost(inTokens: number, outTokens: number, s: AiSettings): number {
  return (inTokens * s.prices.inputPerMTok + outTokens * s.prices.outputPerMTok) / 1_000_000;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

/** The month's AI spend, kept in the ledger. */
export interface Spend {
  month: string;
  total: number;
  calls: number;
  bySeat: Partial<Record<SeatName, number>>;
  /** Spend by UTC day (YYYY-MM-DD), for the daily cap. */
  byDay?: Record<string, number>;
}

const spendKey = (month: string) => `ai:spend:${month}`;
const monthOf = (d: Date) => d.toISOString().slice(0, 7);
const dayOf = (d: Date) => d.toISOString().slice(0, 10);

/** The day's AI spend (UTC day), in dollars. */
export function daySpend(ledger: Ledger, now = new Date()): number {
  return monthSpend(ledger, now).byDay?.[dayOf(now)] ?? 0;
}

/** The shares of the month's budget at which the phone gets one warning each. */
export const SPEND_WARN_AT = [0.5, 0.8] as const;

export function monthSpend(ledger: Ledger, now = new Date()): Spend {
  const month = monthOf(now);
  try {
    const raw = ledger.getState(spendKey(month));
    if (raw) return JSON.parse(raw) as Spend;
  } catch {
    // A damaged record counts as nothing spent; the next call writes a fresh one.
  }
  return { month, total: 0, calls: 0, bySeat: {} };
}

export type CreateFn = (params: Anthropic.MessageCreateParamsNonStreaming) => Promise<Anthropic.Message>;

/** The budget one seat spends from: may it call now, and what did a call cost. */
export interface SeatBudget {
  allowed(): boolean;
  record(usage: Usage): void;
  /** A call that failed (bad key, model name, outage): saved so the Chief can say so. */
  failed?(error: unknown): void;
  /** The same call, with its question and answer kept in the ledger. For a seat that brings its own call. */
  keeping?(create: CreateFn): CreateFn;
}

/** How long a saved AI answer is kept: past the four months or so a strategy needs for a verdict. */
export const KEEP_ANSWERS_DAYS = 180;

const asText = (x: unknown): string => (typeof x === "string" ? x : x == null ? "" : JSON.stringify(x));

/** Ledger key of the last failed AI call: { at, seat, what }. Never the key or the prompt. */
export const AI_ERROR_KEY = "ai:lastError";

/** A short, safe description of an AI error: the HTTP status and error type only. */
export function aiErrorWhat(error: unknown): string {
  const e = error as { status?: number; name?: string; error?: { error?: { type?: string } } };
  const type = e?.error?.error?.type;
  return [e?.status ? `HTTP ${e.status}` : null, type ?? e?.name ?? "error"].filter(Boolean).join(" ");
}

export class AiDesk {
  readonly settings: AiSettings;
  private readonly ledger: Ledger;
  private readonly apiKey: string | undefined;
  private readonly create: CreateFn | undefined;
  private readonly now: () => Date;

  constructor(opts: {
    ledger: Ledger;
    settings: AiSettings;
    apiKey: string | undefined;
    create?: CreateFn;
    now?: () => Date;
  }) {
    this.ledger = opts.ledger;
    this.settings = opts.settings;
    this.apiKey = opts.apiKey;
    this.create = opts.create;
    this.now = opts.now ?? (() => new Date());
  }

  /** Has a key (or a test stand-in). */
  get hasKey(): boolean {
    return Boolean(this.apiKey || this.create);
  }

  seatOn(seat: SeatName): boolean {
    if (seat === "swarm" && this.settings.swarm?.enabled !== true) return false;
    return this.hasKey && this.settings.seats?.[seat] !== false;
  }

  /** The swarm's own monthly limit, inside the desk's. */
  swarmOverBudget(): boolean {
    const cap = this.settings.swarm?.monthlyBudgetUsd ?? 0;
    return (monthSpend(this.ledger, this.now()).bySeat.swarm ?? 0) >= cap;
  }

  overMonthlyBudget(): boolean {
    return monthSpend(this.ledger, this.now()).total >= this.settings.monthlyBudgetUsd;
  }

  /** The day's cap, in dollars. */
  get dailyBudgetUsd(): number {
    return this.settings.dailyBudgetUsd ?? AI_DEFAULTS.dailyBudgetUsd ?? 20;
  }

  overDailyBudget(): boolean {
    return daySpend(this.ledger, this.now()) >= this.dailyBudgetUsd;
  }

  /** Over the month's budget or the day's: every seat stays quiet. */
  overBudget(): boolean {
    return this.overMonthlyBudget() || this.overDailyBudget();
  }

  /**
   * The month's spend warning not sent yet: one when it passes 50% of the budget and one at 80%, each
   * once a month. Changes nothing: call spendWarned(at) once the phone has it, so a warning that was
   * never delivered comes again at the next run.
   */
  spendWarning(): { at: number; text: string } | null {
    const spend = monthSpend(this.ledger, this.now());
    const budget = this.settings.monthlyBudgetUsd;
    if (!(budget > 0)) return null;
    const sent = Number(this.ledger.getState(`ai:spendWarned:${spend.month}`) ?? 0);
    const crossed = SPEND_WARN_AT.filter((at) => spend.total >= at * budget).at(-1);
    if (crossed === undefined || crossed <= sent) return null;
    return {
      at: crossed,
      text: `HELM (CAPTAIN): the AI seats have spent $${spend.total.toFixed(2)}, over ${Math.round(crossed * 100)}% of this month's $${budget} budget. They go quiet if it reaches the budget.`,
    };
  }

  /** Marks this month's warning at `at` (0.5 or 0.8) as sent. */
  spendWarned(at: number): void {
    const key = `ai:spendWarned:${monthSpend(this.ledger, this.now()).month}`;
    if (at > Number(this.ledger.getState(key) ?? 0)) this.ledger.setState(key, String(at));
  }

  /** May this seat call now: key set, seat switched on, month and day under budget. */
  allowed(seat: SeatName): boolean {
    if (seat === "swarm" && this.swarmOverBudget()) return false;
    return this.seatOn(seat) && !this.overBudget();
  }

  /** Adds a call's cost to the month. */
  record(seat: SeatName, usage: Usage): void {
    const s = this.settings;
    const input =
      usage.input_tokens * s.prices.inputPerMTok +
      (usage.cache_creation_input_tokens ?? 0) * s.prices.inputPerMTok * 1.25 +
      (usage.cache_read_input_tokens ?? 0) * s.prices.inputPerMTok * 0.1;
    const cost = (input + usage.output_tokens * s.prices.outputPerMTok) / 1_000_000;
    const spend = monthSpend(this.ledger, this.now());
    spend.total = Math.round((spend.total + cost) * 1_000_000) / 1_000_000;
    spend.calls += 1;
    spend.bySeat[seat] = Math.round(((spend.bySeat[seat] ?? 0) + cost) * 1_000_000) / 1_000_000;
    const day = dayOf(this.now());
    spend.byDay = {
      ...spend.byDay,
      [day]: Math.round(((spend.byDay?.[day] ?? 0) + cost) * 1_000_000) / 1_000_000,
    };
    this.ledger.setState(spendKey(spend.month), JSON.stringify(spend));
  }

  budget(seat: SeatName): SeatBudget {
    return {
      allowed: () => this.allowed(seat),
      record: (u) => this.record(seat, u),
      failed: (e) => this.failed(seat, e),
      keeping: (create) => this.keeping(seat, create),
    };
  }

  /** Passes a call through untouched and keeps its question and answer, or what went wrong, in the ledger. */
  keeping(seat: SeatName, create: CreateFn): CreateFn {
    return async (params) => {
      let response: Anthropic.Message;
      try {
        response = await create(params);
      } catch (error) {
        this.keep(seat, params, "", aiErrorWhat(error));
        throw error;
      }
      const content = Array.isArray(response?.content) ? response.content : [];
      const text = content.map((b) => (b.type === "text" ? b.text : "")).join("");
      const stop = response?.stop_reason;
      const problem = stop === "refusal" ? "declined to answer" : stop === "max_tokens" ? "cut off" : null;
      this.keep(seat, params, text, problem ?? (text.trim() ? null : "empty answer"));
      return response;
    };
  }

  /** Saves one call. A save that fails is logged and never stops the run. */
  private keep(
    seat: SeatName,
    params: Anthropic.MessageCreateParamsNonStreaming,
    answer: string,
    problem: string | null,
  ): void {
    try {
      const now = this.now();
      this.ledger.saveAiAnswer(
        {
          at: now.toISOString(),
          seat,
          model: String(params.model),
          instructions: asText(params.system),
          question: params.messages.map((m) => asText(m.content)).join("\n\n"),
          answer,
          problem,
        },
        new Date(now.getTime() - KEEP_ANSWERS_DAYS * 86_400_000).toISOString(),
      );
    } catch (error) {
      // The error's name only: the desk's logs are public.
      console.warn(`  An AI answer (${seat}) wasn't saved: ${(error as Error)?.name ?? "error"}`);
    }
  }

  /** Saves the last failed call, so a wrong key or model shows up in the Chief's health check. */
  failed(seat: SeatName, error: unknown): void {
    this.ledger.setState(
      AI_ERROR_KEY,
      JSON.stringify({ at: this.now().toISOString(), seat, what: aiErrorWhat(error) }),
    );
  }

  /** The raw call for a seat that needs its own structured answer, or null when that seat is off. */
  caller(seat: SeatName): CreateFn | null {
    return this.seatOn(seat) ? this.keeping(seat, this.client()) : null;
  }

  /** The SDK call, through the paper-only guard's AI fetch. */
  private client(): CreateFn {
    if (this.create) return this.create;
    const client = new Anthropic({ apiKey: this.apiKey, fetch: aiFetch, maxRetries: 1, timeout: 120_000 });
    return (params) => client.messages.create(params);
  }

  /**
   * One seat writes. Returns the text, or null when the seat is off, the month's budget is spent, the
   * model declines or the call fails: every caller carries on without it.
   */
  async write(seat: SeatName, system: string, prompt: string, maxTokens = 3_000): Promise<string | null> {
    if (!this.allowed(seat)) return null;
    try {
      const create = this.keeping(seat, this.client());
      const response = await create({
        model: this.settings.model,
        max_tokens: maxTokens,
        system: `${system}\n\n${HOUSE_RULE}`,
        output_config: { effort: "low" },
        messages: [{ role: "user", content: prompt }],
      });
      this.record(seat, response.usage);
      if (response.stop_reason === "refusal") return null;
      const text = response.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("")
        .trim();
      return text || null;
    } catch (error) {
      this.failed(seat, error);
      return null;
    }
  }
}

/** Added to every seat's instructions. */
const HOUSE_RULE = `House rules: you write for a paper-trading desk; nothing you write places, changes or approves a trade, and you never suggest a real order. Use only the facts you are given; say so when they are too thin to judge. Plain words, no hype, no emojis.`;

/** How an AI note is labeled wherever it appears. */
export const draftLabel = (seat: SeatName) => `${SEATS[seat].title} (AI draft)`;
