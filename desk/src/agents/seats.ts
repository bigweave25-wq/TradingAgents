import Anthropic from "@anthropic-ai/sdk";
import type { Ledger } from "../core/db.ts";
import { aiFetch } from "../core/guard.ts";
import type { AiSettings } from "../core/types.ts";

/**
 * The desk's eight AI seats. House rule, as in Life City: code decides, AI only writes. Every seat drafts
 * text a person reads (a note on an alert, a paragraph in a memo); none can size, approve, veto, promote,
 * retire or trade. All eight are off without ANTHROPIC_API_KEY, and the desk runs the same without them.
 * With the key, every call is priced from its token counts and added to the month's spend in the ledger;
 * once the month reaches `monthlyBudgetUsd` the seats stay quiet until the next month.
 */
export type SeatName = "ivan" | "hank" | "filings" | "recap" | "doctor" | "coach" | "scout" | "chief";

export interface Seat {
  title: string;
  job: string;
  /** When it speaks. */
  when: string;
  /** For the cost estimate: calls a month, and tokens in and out per call (thinking included). */
  callsPerMonth: number;
  inTokens: number;
  outTokens: number;
}

export const SEATS: Record<SeatName, Seat> = {
  ivan: {
    title: "Ivan, the case against",
    job: "the strongest reason not to take each alert, on the alert",
    when: "each alert",
    callsPerMonth: 120,
    inTokens: 2_000,
    outTokens: 1_200,
  },
  hank: {
    title: "Hank's market note",
    job: "two sentences on the market's mood, from SPY's numbers, at the top of the morning list",
    when: "each morning list",
    callsPerMonth: 21,
    inTokens: 1_500,
    outTokens: 1_000,
  },
  filings: {
    title: "Filings reader",
    job: "one sentence on a fresh SEC 8-K for an alerted stock, from the filing itself",
    when: "an alert whose stock filed an 8-K in the last 3 days",
    callsPerMonth: 30,
    inTokens: 4_000,
    outTokens: 1_000,
  },
  recap: {
    title: "Daily recap",
    job: "a short evening note on the day's graded ideas",
    when: "after the close, when something was graded",
    callsPerMonth: 21,
    inTokens: 2_500,
    outTokens: 1_200,
  },
  doctor: {
    title: "Doctor",
    job: "a paragraph explaining a benched recipe's diagnosis, from the code's one-change replays",
    when: "Saturdays, for each benched recipe",
    callsPerMonth: 4,
    inTokens: 3_000,
    outTokens: 1_500,
  },
  coach: {
    title: "Coach",
    job: "a private note on your Paper trade it and Pass taps against how the ideas did",
    when: "Saturdays",
    callsPerMonth: 4,
    inTokens: 4_000,
    outTokens: 1_500,
  },
  scout: {
    title: "Scout writer",
    job: "a plain summary of the week's new repositories and papers",
    when: "Saturdays",
    callsPerMonth: 4,
    inTokens: 4_000,
    outTokens: 1_500,
  },
  chief: {
    title: "Chief's memo",
    job: "a one-page weekly memo from the health report, the league and the changelog",
    when: "Saturdays",
    callsPerMonth: 4,
    inTokens: 8_000,
    outTokens: 2_500,
  },
};

export const SEAT_NAMES = Object.keys(SEATS) as SeatName[];

/** Defaults when desk.json has no "ai" block. Prices are dollars per million tokens. */
export const AI_DEFAULTS: AiSettings = {
  model: "claude-opus-5-5",
  monthlyBudgetUsd: 25,
  prices: { inputPerMTok: 4, outputPerMTok: 20 },
};

export function aiSettings(config: { ai?: AiSettings; caseAgainst?: { model: string } }): AiSettings {
  return { ...AI_DEFAULTS, ...(config.caseAgainst ? { model: config.caseAgainst.model } : {}), ...config.ai };
}

/** What all eight seats would cost in a month at these prices, by seat, in dollars. */
export function estimateMonthly(settings: AiSettings): { total: number; bySeat: Record<SeatName, number> } {
  const bySeat = {} as Record<SeatName, number>;
  let total = 0;
  for (const name of SEAT_NAMES) {
    const s = SEATS[name];
    const cost = s.callsPerMonth * callCost(s.inTokens, s.outTokens, settings);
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
}

const spendKey = (month: string) => `ai:spend:${month}`;
const monthOf = (d: Date) => d.toISOString().slice(0, 7);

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
    return this.hasKey && this.settings.seats?.[seat] !== false;
  }

  overBudget(): boolean {
    return monthSpend(this.ledger, this.now()).total >= this.settings.monthlyBudgetUsd;
  }

  /** May this seat call now: key set, seat switched on, month under budget. */
  allowed(seat: SeatName): boolean {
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
    this.ledger.setState(spendKey(spend.month), JSON.stringify(spend));
  }

  budget(seat: SeatName): SeatBudget {
    return { allowed: () => this.allowed(seat), record: (u) => this.record(seat, u) };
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
      const response = await this.client()({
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
    } catch {
      return null;
    }
  }
}

/** Added to every seat's instructions. */
const HOUSE_RULE = `House rules: you write for a paper-trading desk; nothing you write places, changes or approves a trade, and you never suggest a real order. Use only the facts you are given; say so when they are too thin to judge. Plain words, no hype, no emojis.`;

/** How an AI note is labeled wherever it appears. */
export const draftLabel = (seat: SeatName) => `${SEATS[seat].title} (AI draft)`;
