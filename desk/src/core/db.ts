import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Costs } from "../engine/grade.ts";
import type { TicketResult } from "../exec/adapter.ts";
import type { OrderTicket } from "../exec/ticket.ts";
import { type Mood, type MoodLabel, moodAt, moodSeries } from "../risk/mood.ts";
import type { Alert, Bar, GradeOrder, Outcome, Proposal, Recipe, Verdict } from "./types.ts";

/**
 * The desk's ledger: every run, every idea (taken or not), every ruling, alert and outcome, and every
 * backtest in the trial ledger. Agents read it; only desk code writes it, so nobody grades their own
 * homework. The scoreboard, the film room and a dashboard all read from here.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, note TEXT
);
CREATE TABLE IF NOT EXISTS proposals (
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, recipe_id TEXT NOT NULL, agent TEXT NOT NULL,
  symbol TEXT NOT NULL, side TEXT NOT NULL, based_on TEXT NOT NULL,
  entry_low REAL NOT NULL, entry_high REAL NOT NULL, stop REAL NOT NULL,
  target1 REAL NOT NULL, target2 REAL NOT NULL, atr REAL NOT NULL, last_close REAL NOT NULL,
  avg_volume REAL NOT NULL, score REAL NOT NULL, why TEXT NOT NULL,
  -- what the Risk Desk sized it at, alerted or not, so skipped ideas can be graded too
  shares INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE (recipe_id, symbol, based_on)
);
CREATE TABLE IF NOT EXISTS verdicts (
  proposal_id TEXT NOT NULL, by TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY, proposal_id TEXT NOT NULL UNIQUE, shares INTEGER NOT NULL, risk_dollars REAL NOT NULL,
  out_by TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outcomes (
  proposal_id TEXT NOT NULL, grade_order TEXT NOT NULL, trade_date TEXT NOT NULL, status TEXT NOT NULL,
  fill REAL, exit REAL, r REAL NOT NULL, pnl REAL NOT NULL, graded_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, grade_order)
);
CREATE TABLE IF NOT EXISTS trials (
  id INTEGER PRIMARY KEY AUTOINCREMENT, recipe_id TEXT NOT NULL, genes TEXT NOT NULL, kind TEXT NOT NULL,
  date_from TEXT NOT NULL, date_to TEXT NOT NULL, symbols TEXT NOT NULL, trades INTEGER NOT NULL,
  avg_r REAL, total_r REAL NOT NULL, avg_r_best REAL, created_at TEXT NOT NULL
);
-- the exact bars and recipe behind an idea, so it can be replayed later (desk replay <id>)
CREATE TABLE IF NOT EXISTS snapshots (
  proposal_id TEXT PRIMARY KEY, recipe TEXT NOT NULL, bars TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS user_actions (
  alert_id TEXT NOT NULL, action TEXT NOT NULL, note TEXT, created_at TEXT NOT NULL
);
-- which Telegram message carries which alert, so a tap or a reply can be traced back to it
CREATE TABLE IF NOT EXISTS alert_messages (
  chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, alert_id TEXT NOT NULL, kind TEXT NOT NULL,
  created_at TEXT NOT NULL, PRIMARY KEY (chat_id, message_id)
);
-- alerts that must never reach the phone: held while the kill switch was on, or too late to enter
CREATE TABLE IF NOT EXISTS suppressed_alerts (
  alert_id TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at TEXT NOT NULL
);
-- order tickets, broker-neutral, and what the paper engine made of each
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY, alert_id TEXT NOT NULL UNIQUE, proposal_id TEXT NOT NULL, symbol TEXT NOT NULL,
  after TEXT NOT NULL, body TEXT NOT NULL, adapter TEXT NOT NULL,
  status TEXT NOT NULL, -- working | settled | cancelled
  trade_date TEXT, result TEXT, fill REAL, exit REAL, r REAL, pnl REAL, note TEXT,
  created_at TEXT NOT NULL, settled_at TEXT
);
-- each idea's trade score: the pre score kept as it was at alert time, the post score once graded
CREATE TABLE IF NOT EXISTS scores (
  proposal_id TEXT PRIMARY KEY, pre REAL NOT NULL, factors TEXT NOT NULL, weights TEXT NOT NULL,
  pre_at TEXT NOT NULL, backfilled INTEGER NOT NULL DEFAULT 0, post REAL, post_parts TEXT, post_at TEXT
);
-- the why-it-missed / why-it-worked review of each outlier trade
CREATE TABLE IF NOT EXISTS reviews (
  proposal_id TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
-- every change to the kill switch or the drawdown halt: when, from where (phone, menu, cli or the desk
-- itself) and what changed, so a resume can always be traced later
CREATE TABLE IF NOT EXISTS safety_log (at TEXT NOT NULL, source TEXT NOT NULL, change TEXT NOT NULL);
-- your own fills, replied from your phone: private, never on the public dashboard. source says where a
-- fill came from: telegram (your reply), ibkr-paper or ibkr-live (the IBKR bridge)
CREATE TABLE IF NOT EXISTS my_fills (
  alert_id TEXT PRIMARY KEY, entry REAL NOT NULL, exit REAL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'telegram'
);
`;

/**
 * The market mood each idea was made in (risk/mood.ts): the trend dial crossed with how wild SPY is.
 * Added after the first ledgers, so it is created in migrate(); label "unknown" when the bars didn't
 * cover the idea's signal day.
 */
const MOODS = `
CREATE TABLE IF NOT EXISTS moods (
  proposal_id TEXT PRIMARY KEY, trend TEXT, vol TEXT, label TEXT NOT NULL, spy_atr_pct REAL,
  created_at TEXT NOT NULL
);
`;

/**
 * The scoreboard (lab/scoreboardRound.ts), one row per strategy x asset class x market mood cell each week
 * it ran. Shadow only: nothing reads it to size, veto or alert. asset_class and mood are "all" on the
 * roll-ups; would_size and the tier in force are kept on the strategy roll-up only. Created in migrate().
 */
const SCOREBOARD = `
CREATE TABLE IF NOT EXISTS scoreboard (
  as_of TEXT NOT NULL,
  strategy TEXT NOT NULL,
  asset_class TEXT NOT NULL,
  mood TEXT NOT NULL,
  name TEXT NOT NULL,
  n INTEGER NOT NULL,
  avg_r REAL, win_rate REAL, floor_r REAL, t REAL, cum_r REAL,
  too_few INTEGER NOT NULL,
  score REAL, score_raw REAL,
  tier TEXT NOT NULL,
  tier_in_force TEXT,
  confidence TEXT,
  parts TEXT,
  would_size REAL,
  size_reason TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (as_of, strategy, asset_class, mood)
);
`;

/**
 * What each AI seat was asked and what it said, word for word (agents/seats.ts). A record only: nothing
 * reads it to pick, size, vote or alert, and it stays in the ledger, never on the dashboard or the phone.
 * Created in migrate().
 */
const AI_ANSWERS = `
CREATE TABLE IF NOT EXISTS ai_answers (
  at TEXT NOT NULL, seat TEXT NOT NULL, model TEXT NOT NULL,
  instructions TEXT NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL, problem TEXT
);
CREATE INDEX IF NOT EXISTS ai_answers_at ON ai_answers (at);
`;

/** One saved AI call. The problem is null when the seat answered in full. */
export interface AiAnswer {
  at: string;
  seat: string;
  model: string;
  instructions: string;
  question: string;
  answer: string;
  problem: string | null;
}

/** One cell of the scoreboard as saved. avgR, score and the rest are null where the cell has too few trades. */
export interface ScoreboardRow {
  asOf: string;
  strategy: string;
  assetClass: string;
  mood: string;
  name: string;
  n: number;
  avgR: number | null;
  winRate: number | null;
  floor: number | null;
  t: number | null;
  cumR: number;
  tooFew: boolean;
  score: number | null;
  scoreRaw: number | null;
  tier: string;
  tierInForce: string | null;
  confidence: string | null;
  parts: Record<string, number> | null;
  /** What the allocation rule would size this strategy at (shadow: never applied). Roll-up rows only. */
  wouldSize: number | null;
  sizeReason: string | null;
}

/** An idea's stored mood. trend and vol are null when it is unknown. */
export interface StoredMood {
  trend: Mood["trend"] | null;
  vol: Mood["vol"] | null;
  label: MoodLabel | "unknown";
  atrPct: number | null;
}

/** A Telegram message the desk sent: the alert itself, or a question you can reply to. */
export type MessageKind = "alert" | "why" | "fill" | "resume";

/** Where a fill came from: your Telegram reply, or the IBKR bridge on its paper or live account. */
export type FillSource = "telegram" | "ibkr-paper" | "ibkr-live";

/** Your own fill on an alert, as you replied it (or as the IBKR bridge recorded it). */
export interface MyFill {
  alertId: string;
  entry: number;
  exit: number | null;
  createdAt: string;
  /** When the fill was last changed: for a logged exit, about when you sold. */
  updatedAt?: string;
  /** Missing means "telegram": every fill before the column existed was a reply. */
  source?: FillSource;
}

/**
 * A fill with real money behind it. IBKR paper fills are a simulation, like the desk's own paper
 * tickets: they stay out of the wash-sale warning, the real-vs-paper scorecard and the money gate.
 */
export function isRealFill(f: Pick<MyFill, "source">): boolean {
  return (f.source ?? "telegram") !== "ibkr-paper";
}

export type TicketState = "working" | "settled" | "cancelled";

export interface TicketRow {
  ticket: OrderTicket;
  adapter: string;
  state: TicketState;
  result: TicketResult | null;
  note: string | null;
}

/** Your answer to an alert: you paper traded it, passed on it, or hit the kill switch from it. */
export type UserActionKind = "paper_trade" | "pass" | "kill";

/**
 * Where a kill switch or halt change came from: your phone (a tap or a command to the bot), the Run
 * workflow menu on GitHub, the command line, or the desk itself (the drawdown halt).
 */
export type SafetySource = "phone" | "menu" | "cli" | "desk";

export interface SafetyEntry {
  at: string;
  source: SafetySource;
  change: string;
}

export interface UserAction {
  alertId: string;
  action: UserActionKind;
  note: string | null;
  createdAt: string;
}

export interface ProposalRow extends Proposal {
  shares: number;
  status: "alerted" | "vetoed" | "shadow";
  createdAt: string;
}

export interface GradedRow {
  proposal: ProposalRow;
  alerted: boolean;
  worst: Outcome;
  best: Outcome | null;
}

export interface TrialRow {
  recipeId: string;
  genes: string;
  kind: string;
  dateFrom: string;
  dateTo: string;
  symbols: string;
  trades: number;
  avgR: number | null;
  totalR: number;
  avgRBest: number | null;
  createdAt: string;
}

const now = () => new Date().toISOString();

export class Ledger {
  readonly db: DatabaseSync;
  /**
   * SPY's bars for the run, set by each scan (setMarketBars), so every idea recorded through addProposal is
   * tagged with its mood whatever path made it. Without them an idea is tagged unknown until a back-fill.
   */
  private market: { series: Map<string, Mood>; dates: string[] } | null = null;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after the first ledgers were made; older ledgers get them here. */
  private migrate(): void {
    const has = (table: string, column: string) =>
      this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column) !== undefined;
    if (!has("proposals", "anchor")) this.db.exec("ALTER TABLE proposals ADD COLUMN anchor TEXT");
    if (!has("proposals", "exit_rule")) this.db.exec("ALTER TABLE proposals ADD COLUMN exit_rule TEXT");
    if (!has("tickets", "basis")) this.db.exec("ALTER TABLE tickets ADD COLUMN basis TEXT");
    if (!has("tickets", "costs")) this.db.exec("ALTER TABLE tickets ADD COLUMN costs TEXT");
    if (!has("outcomes", "mfe_r")) this.db.exec("ALTER TABLE outcomes ADD COLUMN mfe_r REAL");
    if (!has("outcomes", "mae_r")) this.db.exec("ALTER TABLE outcomes ADD COLUMN mae_r REAL");
    if (!has("proposals", "break_even_r")) this.db.exec("ALTER TABLE proposals ADD COLUMN break_even_r REAL");
    if (!has("proposals", "gap_half")) this.db.exec("ALTER TABLE proposals ADD COLUMN gap_half INTEGER");
    if (!has("my_fills", "source"))
      this.db.exec("ALTER TABLE my_fills ADD COLUMN source TEXT NOT NULL DEFAULT 'telegram'");
    // New table, nothing to rewrite: ideas from before it are tagged by backfillMoods (risk/mood.ts).
    this.db.exec(MOODS);
    this.db.exec(SCOREBOARD);
    this.db.exec(AI_ANSWERS);
  }

  /** The market's bars for this run (SPY's), and the trend dial's length. Null switches tagging off. */
  setMarketBars(bars: readonly Bar[] | null, trendDays: number): void {
    if (!bars || bars.length === 0) {
      this.market = null;
      return;
    }
    const series = moodSeries(bars, trendDays);
    this.market = { series, dates: [...series.keys()] };
  }

  /** The mood on a signal day from the run's market bars, or null (no bars, or too little history). */
  marketMood(date: string): Mood | null {
    return this.market ? moodAt(this.market.series, this.market.dates, date) : null;
  }

  /** Stores an idea's mood (null: unknown). A known mood replaces an unknown one; a known one stands. */
  saveMood(proposalId: string, mood: Mood | null): void {
    const known = this.moodOf(proposalId);
    if (known && (known.label !== "unknown" || mood === null)) return;
    this.db
      .prepare(
        "INSERT OR REPLACE INTO moods (proposal_id, trend, vol, label, spy_atr_pct, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        proposalId,
        mood?.trend ?? null,
        mood?.vol ?? null,
        mood?.label ?? "unknown",
        mood?.atrPct ?? null,
        now(),
      );
  }

  moodOf(proposalId: string): StoredMood | null {
    const row = this.db.prepare("SELECT * FROM moods WHERE proposal_id = ?").get(proposalId) as
      | Row
      | undefined;
    return row ? moodRow(row) : null;
  }

  /** Every stored mood, by idea. */
  moods(): Map<string, StoredMood> {
    return new Map(
      this.db
        .prepare("SELECT * FROM moods")
        .all()
        .map((row) => [String(row.proposal_id), moodRow(row as Row)]),
    );
  }

  /** Ideas with no mood yet, or an unknown one, for the back-fill. */
  untaggedProposals(): { id: string; basedOn: string }[] {
    return this.db
      .prepare(
        `SELECT p.id, p.based_on FROM proposals p LEFT JOIN moods m ON m.proposal_id = p.id
         WHERE m.proposal_id IS NULL OR m.label = 'unknown'`,
      )
      .all()
      .map((row) => ({ id: String(row.id), basedOn: String(row.based_on) }));
  }

  /** Every bar of `symbol` kept in replay snapshots, one per date (for the mood back-fill). */
  snapshotBars(symbol: string): Bar[] {
    const byDate = new Map<string, Bar>();
    for (const row of this.db
      .prepare(
        "SELECT s.bars FROM snapshots s JOIN proposals p ON p.id = s.proposal_id WHERE p.symbol = ? ORDER BY s.created_at",
      )
      .all(symbol)) {
      try {
        for (const b of JSON.parse(String(row.bars)) as Bar[]) byDate.set(b.date, b);
      } catch {
        // A damaged snapshot adds nothing.
      }
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  }

  close(): void {
    this.db.close();
  }

  startRun(kind: string, note = ""): string {
    const id = `${kind}-${now()}`;
    this.db
      .prepare("INSERT INTO runs (id, kind, started_at, note) VALUES (?, ?, ?, ?)")
      .run(id, kind, now(), note);
    return id;
  }

  finishRun(id: string, note?: string): void {
    this.db
      .prepare("UPDATE runs SET finished_at = ?, note = COALESCE(?, note) WHERE id = ?")
      .run(now(), note ?? null, id);
  }

  /** The latest run of each kind (scan, intraday, review...), newest first. */
  lastRuns(): { kind: string; startedAt: string; finishedAt: string | null; note: string }[] {
    return this.db
      .prepare(
        `SELECT r.kind, r.started_at, r.finished_at, r.note FROM runs r
         WHERE r.started_at = (SELECT MAX(started_at) FROM runs x WHERE x.kind = r.kind)
         ORDER BY r.started_at DESC`,
      )
      .all()
      .map((row) => ({
        kind: String(row.kind),
        startedAt: String(row.started_at),
        finishedAt: row.finished_at === null ? null : String(row.finished_at),
        note: String(row.note ?? ""),
      }));
  }

  /** When the ledger's first run started, or null for a new ledger. */
  /** The most recent runs of every kind, newest first. */
  recentRuns(limit = 30): { kind: string; startedAt: string; finishedAt: string | null; note: string }[] {
    return this.db
      .prepare("SELECT kind, started_at, finished_at, note FROM runs ORDER BY started_at DESC LIMIT ?")
      .all(limit)
      .map((row) => ({
        kind: String(row.kind),
        startedAt: String(row.started_at),
        finishedAt: row.finished_at == null ? null : String(row.finished_at),
        note: String(row.note ?? ""),
      }));
  }

  /** When each run of one kind that scanned something started, from `since` on, newest first. */
  scansSince(kind: string, since: string): string[] {
    return this.db
      .prepare(
        `SELECT started_at FROM runs WHERE kind = ? AND started_at >= ? AND note NOT LIKE 'nothing scanned%'
         ORDER BY started_at DESC`,
      )
      .all(kind, since)
      .map((row) => String(row.started_at));
  }

  firstRunAt(): string | null {
    const row = this.db.prepare("SELECT MIN(started_at) AS first FROM runs").get() as
      | { first: string | null }
      | undefined;
    return row?.first ?? null;
  }

  hasProposal(recipeId: string, symbol: string, basedOn: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM proposals WHERE recipe_id = ? AND symbol = ? AND based_on = ?")
        .get(recipeId, symbol, basedOn) !== undefined
    );
  }

  /** Whether that idea went out as an alert, not only into the record. */
  hasAlerted(recipeId: string, symbol: string, basedOn: string): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM proposals p JOIN alerts a ON a.proposal_id = p.id
           WHERE p.recipe_id = ? AND p.symbol = ? AND p.based_on = ?`,
        )
        .get(recipeId, symbol, basedOn) !== undefined
    );
  }

  addProposal(p: Proposal, shares: number, status: ProposalRow["status"]): void {
    this.db
      .prepare(
        `INSERT INTO proposals (id, run_id, recipe_id, agent, symbol, side, based_on, entry_low, entry_high, stop,
          target1, target2, atr, last_close, avg_volume, score, why, shares, status, created_at, anchor, exit_rule,
          break_even_r, gap_half)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        p.id,
        p.runId,
        p.recipeId,
        p.agent,
        p.symbol,
        p.side,
        p.basedOn,
        p.entryLow,
        p.entryHigh,
        p.stop,
        p.target1,
        p.target2,
        p.atr,
        p.lastClose,
        p.avgVolume,
        p.score,
        p.why,
        shares,
        status,
        now(),
        p.anchor ?? null,
        p.exit ?? null,
        p.breakEvenR ?? null,
        p.gapHalf ? 1 : null,
      );
    // Every path records ideas here, so every idea gets its mood as it is made.
    this.saveMood(p.id, this.marketMood(p.basedOn));
  }

  /** Keeps the exact bars and recipe an idea was drawn from. The first copy stands. */
  saveSnapshot(proposalId: string, recipe: Recipe, bars: readonly Bar[]): void {
    this.db
      .prepare("INSERT OR IGNORE INTO snapshots (proposal_id, recipe, bars, created_at) VALUES (?, ?, ?, ?)")
      .run(proposalId, JSON.stringify(recipe), JSON.stringify(bars), now());
  }

  snapshot(proposalId: string): { recipe: Recipe; bars: Bar[]; createdAt: string } | null {
    const row = this.db.prepare("SELECT * FROM snapshots WHERE proposal_id = ?").get(proposalId) as
      | Row
      | undefined;
    if (!row) return null;
    return {
      recipe: JSON.parse(String(row.recipe)) as Recipe,
      bars: JSON.parse(String(row.bars)) as Bar[],
      createdAt: String(row.created_at),
    };
  }

  addVerdict(v: Verdict): void {
    this.db
      .prepare("INSERT INTO verdicts (proposal_id, by, kind, reason, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(v.proposalId, v.by, v.kind, v.reason, now());
  }

  verdicts(proposalId: string): Verdict[] {
    return this.db
      .prepare("SELECT proposal_id, by, kind, reason FROM verdicts WHERE proposal_id = ? ORDER BY rowid")
      .all(proposalId)
      .map((row) => ({
        proposalId: String(row.proposal_id),
        by: String(row.by),
        kind: row.kind as Verdict["kind"],
        reason: String(row.reason),
      }));
  }

  /** Every verdict one desk member gave, oldest first. */
  verdictsBy(by: string): Verdict[] {
    return this.db
      .prepare("SELECT proposal_id, by, kind, reason FROM verdicts WHERE by = ? ORDER BY rowid")
      .all(by)
      .map((row) => ({
        proposalId: String(row.proposal_id),
        by: String(row.by),
        kind: row.kind as Verdict["kind"],
        reason: String(row.reason),
      }));
  }

  addAlert(a: Alert): void {
    this.db
      .prepare(
        "INSERT INTO alerts (id, proposal_id, shares, risk_dollars, out_by, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(a.id, a.proposalId, a.shares, a.riskDollars, a.outBy, a.text, a.createdAt);
  }

  /**
   * Alerts made in [from, to) that no Telegram message carries yet and that were not suppressed: the
   * ones held for the morning list, or left behind by a failed send.
   */
  unsentAlerts(from: string, to: string): Alert[] {
    return this.db
      .prepare(
        `SELECT a.* FROM alerts a WHERE a.created_at >= ? AND a.created_at < ?
           AND NOT EXISTS (SELECT 1 FROM alert_messages m WHERE m.alert_id = a.id AND m.kind = 'alert')
           AND NOT EXISTS (SELECT 1 FROM suppressed_alerts s WHERE s.alert_id = a.id)
         ORDER BY a.created_at`,
      )
      .all(from, to)
      .map(toAlert);
  }

  /** Marks alerts so they never go to the phone, with the reason (kept the first time). */
  suppressAlerts(ids: readonly string[], reason: string): void {
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO suppressed_alerts (alert_id, reason, created_at) VALUES (?, ?, ?)",
    );
    for (const id of ids) insert.run(id, reason, now());
  }

  /** Why an alert was kept off the phone, or null. */
  suppressedReason(alertId: string): string | null {
    const row = this.db.prepare("SELECT reason FROM suppressed_alerts WHERE alert_id = ?").get(alertId);
    return row ? String(row.reason) : null;
  }

  /** Every alert made at or after this instant, oldest first. */
  alertsSince(from: string): Alert[] {
    return this.db
      .prepare("SELECT * FROM alerts WHERE created_at >= ? ORDER BY created_at")
      .all(from)
      .map(toAlert);
  }

  alertsFor(basedOn: string): Alert[] {
    return this.db
      .prepare(
        `SELECT a.* FROM alerts a JOIN proposals p ON p.id = a.proposal_id WHERE p.based_on = ? ORDER BY a.created_at`,
      )
      .all(basedOn)
      .map(toAlert);
  }

  /** Proposals not yet graded (worst case), oldest first. */
  ungraded(): ProposalRow[] {
    return this.db
      .prepare(
        `SELECT * FROM proposals p WHERE NOT EXISTS
           (SELECT 1 FROM outcomes o WHERE o.proposal_id = p.id AND o.grade_order = 'worst')
         ORDER BY based_on, symbol`,
      )
      .all()
      .map(toProposal);
  }

  saveOutcome(o: Outcome): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO outcomes (proposal_id, grade_order, trade_date, status, fill, exit, r, pnl, graded_at,
           mfe_r, mae_r)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.proposalId,
        o.order,
        o.tradeDate,
        o.status,
        o.fill,
        o.exit,
        o.r,
        o.pnl,
        now(),
        o.mfeR ?? null,
        o.maeR ?? null,
      );
  }

  /** Every graded proposal, oldest first, alerted or not. */
  graded(filter: { recipeId?: string; alertedOnly?: boolean } = {}): GradedRow[] {
    const rows = this.db
      .prepare(
        `SELECT p.*, (SELECT COUNT(*) FROM alerts a WHERE a.proposal_id = p.id) AS alerted,
           w.trade_date AS w_date, w.status AS w_status, w.fill AS w_fill, w.exit AS w_exit, w.r AS w_r, w.pnl AS w_pnl,
           w.mfe_r AS w_mfe, w.mae_r AS w_mae,
           b.trade_date AS b_date, b.status AS b_status, b.fill AS b_fill, b.exit AS b_exit, b.r AS b_r, b.pnl AS b_pnl,
           b.mfe_r AS b_mfe, b.mae_r AS b_mae
         FROM proposals p
         JOIN outcomes w ON w.proposal_id = p.id AND w.grade_order = 'worst'
         LEFT JOIN outcomes b ON b.proposal_id = p.id AND b.grade_order = 'best'
         WHERE (? IS NULL OR p.recipe_id = ?)
         ORDER BY w.trade_date, p.symbol`,
      )
      .all(filter.recipeId ?? null, filter.recipeId ?? null);
    return rows
      .map((row) => ({
        proposal: toProposal(row),
        alerted: Number(row.alerted) > 0,
        worst: toOutcome(row, "w", "worst"),
        best: row.b_status == null ? null : toOutcome(row, "b", "best"),
      }))
      .filter((g) => !filter.alertedOnly || g.alerted);
  }

  addTrial(t: Omit<TrialRow, "createdAt">): void {
    this.db
      .prepare(
        `INSERT INTO trials (recipe_id, genes, kind, date_from, date_to, symbols, trades, avg_r, total_r, avg_r_best, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.recipeId,
        t.genes,
        t.kind,
        t.dateFrom,
        t.dateTo,
        t.symbols,
        t.trades,
        t.avgR,
        t.totalR,
        t.avgRBest,
        now(),
      );
  }

  trials(recipeId?: string): TrialRow[] {
    return this.db
      .prepare("SELECT * FROM trials WHERE (? IS NULL OR recipe_id = ?) ORDER BY id")
      .all(recipeId ?? null, recipeId ?? null)
      .map((row) => ({
        recipeId: String(row.recipe_id),
        genes: String(row.genes),
        kind: String(row.kind),
        dateFrom: String(row.date_from),
        dateTo: String(row.date_to),
        symbols: String(row.symbols),
        trades: Number(row.trades),
        avgR: row.avg_r == null ? null : Number(row.avg_r),
        totalR: Number(row.total_r),
        avgRBest: row.avg_r_best == null ? null : Number(row.avg_r_best),
        createdAt: String(row.created_at),
      }));
  }

  proposal(id: string): ProposalRow | null {
    const row = this.db.prepare("SELECT * FROM proposals WHERE id = ?").get(id);
    return row ? toProposal(row) : null;
  }

  /** Every logged idea, alerted, vetoed or shadow, oldest first. */
  proposals(): ProposalRow[] {
    return this.db
      .prepare("SELECT * FROM proposals ORDER BY based_on, symbol, recipe_id")
      .all()
      .map(toProposal);
  }

  alert(id: string): Alert | null {
    const row = this.db.prepare("SELECT * FROM alerts WHERE id = ?").get(id);
    return row ? toAlert(row) : null;
  }

  /** Ties a sent Telegram message to its alert: the alert, "why" you passed, or your "fill". */
  addAlertMessage(chatId: string, messageId: number, alertId: string, kind: MessageKind): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO alert_messages (chat_id, message_id, alert_id, kind, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(chatId, messageId, alertId, kind, now());
  }

  alertMessage(chatId: string, messageId: number): { alertId: string; kind: MessageKind } | null {
    const row = this.db
      .prepare("SELECT alert_id, kind FROM alert_messages WHERE chat_id = ? AND message_id = ?")
      .get(chatId, messageId);
    return row ? { alertId: String(row.alert_id), kind: row.kind as MessageKind } : null;
  }

  /**
   * Saves your fill on an alert. A later reply replaces it, e.g. to add the exit. A paper fill from the
   * IBKR bridge never replaces a real one.
   */
  saveMyFill(alertId: string, entry: number, exit: number | null, source: FillSource = "telegram"): void {
    this.db
      .prepare(
        `INSERT INTO my_fills (alert_id, entry, exit, created_at, updated_at, source) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (alert_id) DO UPDATE SET entry = excluded.entry, exit = excluded.exit,
           updated_at = excluded.updated_at, source = excluded.source
         WHERE excluded.source <> 'ibkr-paper' OR my_fills.source = 'ibkr-paper'`,
      )
      .run(alertId, entry, exit, now(), now(), source);
  }

  myFills(): MyFill[] {
    return this.db
      .prepare("SELECT * FROM my_fills ORDER BY created_at")
      .all()
      .map((r) => ({
        alertId: String(r.alert_id),
        entry: Number(r.entry),
        exit: r.exit == null ? null : Number(r.exit),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
        source: (r.source == null ? "telegram" : String(r.source)) as FillSource,
      }));
  }

  addUserAction(alertId: string, action: UserActionKind, note: string | null = null): void {
    this.db
      .prepare("INSERT INTO user_actions (alert_id, action, note, created_at) VALUES (?, ?, ?, ?)")
      .run(alertId, action, note, now());
  }

  /** Records a change to the kill switch or the drawdown halt. Never deleted. */
  logSafety(source: SafetySource, change: string): void {
    this.db
      .prepare("INSERT INTO safety_log (at, source, change) VALUES (?, ?, ?)")
      .run(now(), source, change);
  }

  /** Every kill switch and halt change, oldest first. */
  safetyLog(): SafetyEntry[] {
    return this.db
      .prepare("SELECT * FROM safety_log ORDER BY rowid")
      .all()
      .map((r) => ({ at: String(r.at), source: r.source as SafetySource, change: String(r.change) }));
  }

  /** Adds your few words to the latest pass on an alert. False if you never passed on it. */
  notePass(alertId: string, note: string): boolean {
    const result = this.db
      .prepare(
        `UPDATE user_actions SET note = ? WHERE rowid =
           (SELECT MAX(rowid) FROM user_actions WHERE alert_id = ? AND action = 'pass')`,
      )
      .run(note, alertId);
    return Number(result.changes) > 0;
  }

  /** Your latest paper trade or pass on an alert; a kill switch tap is not an answer to the alert. */
  userAction(alertId: string): UserAction | null {
    const row = this.db
      .prepare(
        `SELECT * FROM user_actions WHERE alert_id = ? AND action IN ('paper_trade', 'pass')
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(alertId);
    return row
      ? {
          alertId: String(row.alert_id),
          action: row.action as UserActionKind,
          note: row.note == null ? null : String(row.note),
          createdAt: String(row.created_at),
        }
      : null;
  }

  addTicket(t: OrderTicket, adapter: string): void {
    this.db
      .prepare(
        `INSERT INTO tickets (id, alert_id, proposal_id, symbol, after, body, adapter, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'working', ?)`,
      )
      .run(
        t.id,
        t.alertId,
        t.proposalId,
        t.symbol,
        t.timeLimit.after,
        JSON.stringify(t),
        adapter,
        t.createdAt,
      );
  }

  /** Every ticket, oldest session first. */
  tickets(state?: TicketState): TicketRow[] {
    return this.db
      .prepare("SELECT * FROM tickets WHERE (? IS NULL OR status = ?) ORDER BY after, symbol, id")
      .all(state ?? null, state ?? null)
      .map(toTicketRow);
  }

  ticket(id: string): TicketRow | null {
    const row = this.db.prepare("SELECT * FROM tickets WHERE id = ?").get(id);
    return row ? toTicketRow(row) : null;
  }

  settleTicket(r: TicketResult): void {
    this.db
      .prepare(
        `UPDATE tickets SET status = 'settled', trade_date = ?, result = ?, fill = ?, exit = ?, r = ?, pnl = ?,
           basis = ?, costs = ?, settled_at = ? WHERE id = ? AND status = 'working'`,
      )
      .run(
        r.tradeDate,
        r.status,
        r.fill,
        r.exit,
        r.r,
        r.pnl,
        r.basis ?? "daily",
        r.costs ? JSON.stringify(r.costs) : null,
        now(),
        r.ticketId,
      );
  }

  cancelTicket(id: string, note: string): void {
    this.db
      .prepare(
        "UPDATE tickets SET status = 'cancelled', note = ?, settled_at = ? WHERE id = ? AND status = 'working'",
      )
      .run(note, now(), id);
  }

  /**
   * Saves a week's scoreboard. A rerun of the same day replaces that day's rows, so the weekly job can be
   * run twice without doubling anything. `writes` and `deletes` are state keys set and removed in the same
   * transaction, so the rows, the tiers in force and their pacing dates are saved together or not at all.
   */
  saveScoreboard(
    asOf: string,
    rows: readonly ScoreboardRow[],
    writes: Readonly<Record<string, string>> = {},
    deletes: readonly string[] = [],
  ): void {
    this.db.exec("BEGIN");
    try {
      for (const [key, value] of Object.entries(writes)) this.setState(key, value);
      for (const key of deletes) this.deleteState(key);
      this.db.prepare("DELETE FROM scoreboard WHERE as_of = ?").run(asOf);
      const insert = this.db.prepare(
        `INSERT INTO scoreboard (as_of, strategy, asset_class, mood, name, n, avg_r, win_rate, floor_r, t, cum_r,
           too_few, score, score_raw, tier, tier_in_force, confidence, parts, would_size, size_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows)
        insert.run(
          asOf,
          r.strategy,
          r.assetClass,
          r.mood,
          r.name,
          r.n,
          r.avgR,
          r.winRate,
          r.floor,
          r.t,
          r.cumR,
          r.tooFew ? 1 : 0,
          r.score,
          r.scoreRaw,
          r.tier,
          r.tierInForce,
          r.confidence,
          r.parts ? JSON.stringify(r.parts) : null,
          r.wouldSize,
          r.sizeReason,
          now(),
        );
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** How many distinct days the scoreboard was saved before `day`: the weekly looks already taken. */
  scoreboardLooksBefore(day: string): number {
    const row = this.db.prepare("SELECT COUNT(DISTINCT as_of) AS n FROM scoreboard WHERE as_of < ?").get(day);
    return Number(row?.n ?? 0);
  }

  /** The newest saved scoreboard, every cell, strategy roll-ups first. */
  scoreboardLatest(): ScoreboardRow[] {
    const row = this.db.prepare("SELECT MAX(as_of) AS d FROM scoreboard").get();
    if (!row || row.d == null) return [];
    return this.db
      .prepare(
        `SELECT * FROM scoreboard WHERE as_of = ?
         ORDER BY strategy, (asset_class != 'all'), asset_class, (mood != 'all'), mood`,
      )
      .all(String(row.d))
      .map(scoreboardRow);
  }

  /** A strategy's roll-up row from each week it ran, the newest `limit`, oldest first. */
  scoreboardHistory(strategy: string, limit = 12): ScoreboardRow[] {
    return this.db
      .prepare(
        `SELECT * FROM (SELECT * FROM scoreboard WHERE strategy = ? AND asset_class = 'all' AND mood = 'all'
           ORDER BY as_of DESC LIMIT ?) ORDER BY as_of`,
      )
      .all(strategy, limit)
      .map(scoreboardRow);
  }

  /** When a state key was last set, as an ISO time. */
  stateSince(key: string): string | null {
    const row = this.db.prepare("SELECT updated_at FROM state WHERE key = ?").get(key);
    return row ? String(row.updated_at) : null;
  }

  /**
   * Keeps an idea's pre score. The first one stays: a later call (say, a backfill) never overwrites the
   * score the alert went out with.
   */
  savePre(proposalId: string, pre: number, factors: object, weights: object, backfilled = false): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO scores (proposal_id, pre, factors, weights, pre_at, backfilled)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(proposalId, pre, JSON.stringify(factors), JSON.stringify(weights), now(), backfilled ? 1 : 0);
  }

  savePost(proposalId: string, post: number, parts: object): void {
    this.db
      .prepare("UPDATE scores SET post = ?, post_parts = ?, post_at = ? WHERE proposal_id = ?")
      .run(post, JSON.stringify(parts), now(), proposalId);
  }

  scoreOf(proposalId: string): ScoreRow | null {
    const row = this.db.prepare("SELECT * FROM scores WHERE proposal_id = ?").get(proposalId);
    return row ? toScore(row) : null;
  }

  scores(): ScoreRow[] {
    return this.db.prepare("SELECT * FROM scores ORDER BY pre_at").all().map(toScore);
  }

  /** Saves an outlier's review once; returns false when it already had one. */
  saveReview(proposalId: string, kind: string, body: object): boolean {
    const r = this.db
      .prepare("INSERT OR IGNORE INTO reviews (proposal_id, kind, body, created_at) VALUES (?, ?, ?, ?)")
      .run(proposalId, kind, JSON.stringify(body), now());
    return Number(r.changes) > 0;
  }

  reviews(): { proposalId: string; kind: string; body: unknown; sent: boolean; createdAt: string }[] {
    return this.db
      .prepare("SELECT * FROM reviews ORDER BY created_at")
      .all()
      .map((row) => ({
        proposalId: String(row.proposal_id),
        kind: String(row.kind),
        body: JSON.parse(String(row.body)),
        sent: Number(row.sent) > 0,
        createdAt: String(row.created_at),
      }));
  }

  markReviewSent(proposalId: string): void {
    this.db.prepare("UPDATE reviews SET sent = 1 WHERE proposal_id = ?").run(proposalId);
  }

  /** Saves one AI call and drops those from before `keepSince` (ISO time), so the ledger stays small. */
  saveAiAnswer(a: AiAnswer, keepSince: string): void {
    this.db
      .prepare(
        "INSERT INTO ai_answers (at, seat, model, instructions, question, answer, problem) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(a.at, a.seat, a.model, a.instructions, a.question, a.answer, a.problem);
    this.db.prepare("DELETE FROM ai_answers WHERE at < ?").run(keepSince);
  }

  /** The saved AI calls since `since` (ISO time), newest first. */
  aiAnswers(since: string): AiAnswer[] {
    return this.db
      .prepare("SELECT * FROM ai_answers WHERE at >= ? ORDER BY at DESC, rowid DESC")
      .all(since)
      .map((row) => ({
        at: String(row.at),
        seat: String(row.seat),
        model: String(row.model),
        instructions: String(row.instructions),
        question: String(row.question),
        answer: String(row.answer),
        problem: row.problem == null ? null : String(row.problem),
      }));
  }

  getState(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM state WHERE key = ?").get(key);
    return row ? String(row.value) : null;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO state (key, value, updated_at) VALUES (?, ?, ?)")
      .run(key, value, now());
  }

  deleteState(key: string): void {
    this.db.prepare("DELETE FROM state WHERE key = ?").run(key);
  }

  /** The state keys that start with `prefix`, sorted. */
  stateKeys(prefix: string): string[] {
    return this.db
      .prepare("SELECT key FROM state WHERE substr(key, 1, ?) = ? ORDER BY key")
      .all(prefix.length, prefix)
      .map((row) => String(row.key));
  }

  /** Deletes state keys that start with `prefix` and were last written before `before` (ISO time). */
  pruneState(prefix: string, before: string): void {
    this.db
      .prepare("DELETE FROM state WHERE substr(key, 1, ?) = ? AND updated_at < ?")
      .run(prefix.length, prefix, before);
  }
}

type Row = Record<string, unknown>;

function scoreboardRow(row: Row): ScoreboardRow {
  const num = (x: unknown) => (x == null ? null : Number(x));
  const str = (x: unknown) => (x == null ? null : String(x));
  return {
    asOf: String(row.as_of),
    strategy: String(row.strategy),
    assetClass: String(row.asset_class),
    mood: String(row.mood),
    name: String(row.name),
    n: Number(row.n),
    avgR: num(row.avg_r),
    winRate: num(row.win_rate),
    floor: num(row.floor_r),
    t: num(row.t),
    cumR: Number(row.cum_r),
    tooFew: Number(row.too_few) === 1,
    score: num(row.score),
    scoreRaw: num(row.score_raw),
    tier: String(row.tier),
    tierInForce: str(row.tier_in_force),
    confidence: str(row.confidence),
    parts: row.parts == null ? null : (JSON.parse(String(row.parts)) as Record<string, number>),
    wouldSize: num(row.would_size),
    sizeReason: str(row.size_reason),
  };
}

function moodRow(row: Row): StoredMood {
  return {
    trend: row.trend == null ? null : (String(row.trend) as StoredMood["trend"]),
    vol: row.vol == null ? null : (String(row.vol) as StoredMood["vol"]),
    label: String(row.label) as StoredMood["label"],
    atrPct: row.spy_atr_pct == null ? null : Number(row.spy_atr_pct),
  };
}

/** An idea's stored trade score. */
export interface ScoreRow {
  proposalId: string;
  pre: number;
  factors: Record<string, number>;
  weights: Record<string, number>;
  preAt: string;
  /** Worked out after the fact for an idea alerted before scores were kept. */
  backfilled: boolean;
  post: number | null;
  postParts: Record<string, unknown> | null;
}

function toScore(row: Row): ScoreRow {
  return {
    proposalId: String(row.proposal_id),
    pre: Number(row.pre),
    factors: JSON.parse(String(row.factors)),
    weights: JSON.parse(String(row.weights)),
    preAt: String(row.pre_at),
    backfilled: Number(row.backfilled) > 0,
    post: row.post == null ? null : Number(row.post),
    postParts: row.post_parts == null ? null : JSON.parse(String(row.post_parts)),
  };
}

function toProposal(row: Row): ProposalRow {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    recipeId: String(row.recipe_id),
    agent: String(row.agent),
    symbol: String(row.symbol),
    side: row.side as ProposalRow["side"],
    basedOn: String(row.based_on),
    entryLow: Number(row.entry_low),
    entryHigh: Number(row.entry_high),
    stop: Number(row.stop),
    target1: Number(row.target1),
    target2: Number(row.target2),
    atr: Number(row.atr),
    lastClose: Number(row.last_close),
    avgVolume: Number(row.avg_volume),
    score: Number(row.score),
    why: String(row.why),
    shares: Number(row.shares),
    status: row.status as ProposalRow["status"],
    createdAt: String(row.created_at),
    ...(row.anchor === "open" || row.anchor === "pullback" ? { anchor: row.anchor } : {}),
    ...(row.exit_rule === "time" || row.exit_rule === "trail" ? { exit: row.exit_rule } : {}),
    ...(row.break_even_r != null ? { breakEvenR: Number(row.break_even_r) } : {}),
    ...(row.gap_half ? { gapHalf: true as const } : {}),
  };
}

function toAlert(row: Row): Alert {
  return {
    id: String(row.id),
    proposalId: String(row.proposal_id),
    shares: Number(row.shares),
    riskDollars: Number(row.risk_dollars),
    outBy: String(row.out_by),
    text: String(row.text),
    createdAt: String(row.created_at),
  };
}

function toOutcome(row: Row, prefix: "w" | "b", order: GradeOrder): Outcome {
  const num = (v: unknown) => (v == null ? null : Number(v));
  return {
    proposalId: String(row.id),
    order,
    tradeDate: String(row[`${prefix}_date`]),
    status: row[`${prefix}_status`] as Outcome["status"],
    fill: num(row[`${prefix}_fill`]),
    exit: num(row[`${prefix}_exit`]),
    r: Number(row[`${prefix}_r`]),
    pnl: Number(row[`${prefix}_pnl`]),
    mfeR: num(row[`${prefix}_mfe`]),
    maeR: num(row[`${prefix}_mae`]),
  };
}

function toTicketRow(row: Row): TicketRow {
  const num = (v: unknown) => (v == null ? null : Number(v));
  const state = row.status as TicketState;
  return {
    ticket: JSON.parse(String(row.body)) as OrderTicket,
    adapter: String(row.adapter),
    state,
    result:
      state === "settled"
        ? {
            ticketId: String(row.id),
            tradeDate: String(row.trade_date),
            status: row.result as TicketResult["status"],
            fill: num(row.fill),
            exit: num(row.exit),
            r: Number(row.r),
            pnl: Number(row.pnl),
            basis: row.basis === "minute" ? "minute" : "daily",
            ...(row.costs == null ? {} : { costs: JSON.parse(String(row.costs)) as Costs }),
          }
        : null,
    note: row.note == null ? null : String(row.note),
  };
}
