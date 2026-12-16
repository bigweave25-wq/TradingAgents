// The public dashboard: every idea the desk has logged, its levels and status, and the paper
// account's running score against SPY. The repository is public, so the page shows only what the desk
// computes from market data: no taps, pass notes, chat IDs or keys. Paper only; nothing is ordered.
import { lastMoonshots, type MoonshotScan } from "../agents/moonshot.ts";
import { QUANT_RECIPE } from "../agents/quinn.ts";
import { BUCKET_LABEL, bucketOf } from "../core/buckets.ts";
import { nextTradingDay } from "../core/calendar.ts";
import { dayLabel } from "../core/clock.ts";
import type { GradedRow, Ledger, ProposalRow, TicketRow } from "../core/db.ts";
import type { Bar, DeskConfig, Outcome, OutcomeStatus, Verdict } from "../core/types.ts";
import { type EarningsStatus, earningsStatus } from "../data/earnings.ts";
import { type BucketRecord, bucketRecord, gateScore } from "../exec/engine.ts";
import { ivanScore, ivanSection } from "./ivan.ts";
import { SITE_NAV_CSS, siteNav } from "./siteNav.ts";

export type IdeaStatus = "Open" | "Hit target" | "Hit stop" | "Expired" | "Out at time stop";

/** The status shown for an idea: graded worst case, or Open while its session hasn't been graded. */
export function ideaStatus(worst: Outcome | null): IdeaStatus {
  if (!worst) return "Open";
  switch (worst.status) {
    case "target1":
    case "target2":
      return "Hit target";
    case "stop":
      return "Hit stop";
    case "expired":
    case "no_fill":
      return "Expired";
    case "close":
      return "Out at time stop";
  }
}

export interface ScorePoint {
  date: string;
  /** Paper account change since the start, in percent. */
  desk: number;
  /** SPY's change over the same span, in percent, or null without SPY data for that day. */
  spy: number | null;
}

/**
 * The paper account against SPY, one point per graded session. Only alerts count toward the account,
 * graded worst case, as in the journal. SPY is measured from the close the first alert was planned on.
 */
export function scoreSeries(graded: GradedRow[], config: DeskConfig, spy: Bar[] | null): ScorePoint[] {
  const alerts = graded.filter((g) => g.alerted);
  const first = alerts[0];
  if (!first) return [];
  const spyClose = new Map((spy ?? []).map((b) => [b.date, b.close]));
  const base = spyClose.get(first.proposal.basedOn) ?? null;
  const byDate = new Map<string, number>();
  for (const g of alerts) byDate.set(g.worst.tradeDate, (byDate.get(g.worst.tradeDate) ?? 0) + g.worst.pnl);
  const points: ScorePoint[] = [{ date: first.proposal.basedOn, desk: 0, spy: base === null ? null : 0 }];
  let pnl = 0;
  for (const date of [...byDate.keys()].sort()) {
    pnl += byDate.get(date) ?? 0;
    const close = spyClose.get(date);
    points.push({
      date,
      desk: (pnl / config.account.size) * 100,
      spy: base !== null && close !== undefined ? (close / base - 1) * 100 : null,
    });
  }
  return points;
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
const pct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}%`;
const r = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;
const px = (x: number) => x.toFixed(2);
const money = (x: number) =>
  `${x < 0 ? "-" : ""}$${Math.abs(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function chartSvg(points: ScorePoint[]): string {
  if (points.length < 2) return `<p class="empty">The chart starts once the first alert is graded.</p>`;
  const W = 720;
  const H = 260;
  const L = 84;
  const R = 12;
  const T = 14;
  const B = 42;
  const values = points.flatMap((p) => [p.desk, ...(p.spy === null ? [] : [p.spy])]);
  let lo = Math.min(0, ...values);
  let hi = Math.max(0, ...values);
  const pad = (hi - lo) * 0.1 || 1;
  lo -= pad;
  hi += pad;
  const x = (i: number) => L + (i / (points.length - 1)) * (W - L - R);
  const y = (v: number) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const path = (pick: (p: ScorePoint) => number | null) =>
    points
      .map((p, i) => [i, pick(p)] as const)
      .filter(([, v]) => v !== null)
      .map(([i, v], k) => `${k ? "L" : "M"}${x(i).toFixed(1)},${y(v as number).toFixed(1)}`)
      .join("");
  const ticks = [lo, (lo + hi) / 2, hi].map(
    (v) =>
      `<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="grid"/>` +
      `<text x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end" class="tick">${v.toFixed(1)}%</text>`,
  );
  const last = points.at(-1) as ScorePoint;
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Paper account ${pct(last.desk)} against SPY ${last.spy === null ? "unknown" : pct(last.spy)} since ${esc(points[0]?.date ?? "")}">
${ticks.join("\n")}
<line x1="${L}" x2="${W - R}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" class="zero"/>
<path d="${path((p) => p.spy)}" class="spy"/>
<path d="${path((p) => p.desk)}" class="desk"/>
<text x="${L}" y="${H - 8}" class="tick">${esc(points[0]?.date ?? "")}</text>
<text x="${W - R}" y="${H - 8}" text-anchor="end" class="tick">${esc(last.date)}</text>
</svg>`;
}

export interface DashboardInput {
  ideas: ProposalRow[];
  graded: GradedRow[];
  config: DeskConfig;
  spy: Bar[] | null;
  generatedAt: Date;
  /** Paper tickets; their fills and P&L score the money gate. */
  tickets?: TicketRow[];
  /** Mo's latest moonshot list. */
  moonshots?: MoonshotScan | null;
  /** Ivan's verdicts on alerts, to score his calls. */
  ivan?: Verdict[];
  /** Whether the earnings blackout is working, in one line. */
  earnings?: EarningsStatus | null;
  /** The latest run of each kind, so a quiet day shows as quiet and a stopped schedule shows as stopped. */
  runs?: readonly DeskRun[];
}

export interface DeskRun {
  kind: string;
  startedAt: string;
  finishedAt: string | null;
  note: string;
}

const RUN_LABEL: Record<string, string> = {
  scan: "Morning scan",
  intraday: "Pre-market and intraday scan",
  review: "Evening grading",
  crypto: "Crypto scan (daily, after midnight UTC)",
  futures: "Futures and commodities scan (after the close)",
};

/** Turned-down and shadow ideas shown on the page, newest first. Alerts always show. */
const IDEA_ROWS = 300;

/**
 * The ideas the public page may show at `now`. Quinn's picks in shadow (never alerted) stay private until
 * their trade day is over: the morning scan logs them before the open, and this page is public. An alerted
 * quant pick shows like every alert.
 */
export function publicIdeas(ideas: readonly ProposalRow[], now: Date): ProposalRow[] {
  const today = now.toISOString().slice(0, 10);
  return ideas.filter(
    (p) => p.status === "alerted" || !QUANT_RECIPE.test(p.recipeId) || nextTradingDay(p.basedOn) < today,
  );
}

/** The calendar day after `date`: crypto trades every day. */
const nextDay = (date: string) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

/** When each part of the desk last ran, and what it found, including "nothing". */
export function activitySection(runs: readonly DeskRun[], now: Date): string {
  const ago = (iso: string) => {
    const minutes = Math.max(0, Math.round((now.getTime() - new Date(iso).getTime()) / 60_000));
    return minutes < 60
      ? `${minutes} min ago`
      : minutes < 48 * 60
        ? `${Math.round(minutes / 60)} h ago`
        : `${Math.round(minutes / 1440)} days ago`;
  };
  const rows = Object.entries(RUN_LABEL).map(([kind, label]) => {
    const run = runs.find((r) => r.kind === kind);
    // The "ago" is worked out again when the page opens (the script below), so it never freezes at build time.
    return `<tr><td>${label}</td><td>${run ? `${esc(run.startedAt.slice(0, 16).replace("T", " "))} UTC (<span class="ago" data-at="${esc(run.startedAt)}">${ago(run.startedAt)}</span>)` : "Not run yet"}</td><td>${run ? esc(run.finishedAt ? run.note || "ran" : "started, not finished") : ""}</td></tr>`;
  });
  return `<h2>Desk activity</h2>
<div class="wrap"><table>
<thead><tr><th>Part</th><th>Last run</th><th>What it found</th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody></table></div>
<p class="sub">On a weekday the scan runs every 30 minutes in the early pre-market, then every 15 minutes from 5:30 AM MT to the close. If these times stop moving, GitHub's schedule is off: in the Actions tab, open Desk alerts and tap Enable workflow.</p>
<script>
for (const el of document.querySelectorAll(".ago[data-at]")) {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(el.dataset.at)) / 60000));
  el.textContent = m < 60 ? m + " min ago" : m < 2880 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " days ago";
}
</script>`;
}

const RESULT_LABEL: Record<OutcomeStatus, string> = {
  no_fill: "Not filled",
  expired: "Expired",
  stop: "Hit stop",
  target1: "Hit target",
  target2: "Hit target",
  close: "Out at time stop",
};

/** The money gate's progress and every paper ticket. */
function ticketsSection(tickets: TicketRow[], config: DeskConfig, spy: Bar[] | null): string {
  const g = gateScore(tickets, config, spy);
  const share = Math.min(1, g.trades / g.needed);
  const toneOf = (v: number | null) => (v === null ? "" : v >= 0 ? "pos" : "neg");
  const rows = [...tickets]
    .sort((a, b) => b.ticket.timeLimit.after.localeCompare(a.ticket.timeLimit.after))
    .map(({ ticket: t, state, result: res }) => {
      const label = res ? RESULT_LABEL[res.status] : state === "cancelled" ? "Cancelled" : "Working";
      const cls = label.toLowerCase().replace(/ /g, "-");
      const [t1, t2] = t.targets;
      const filled = res && res.fill !== null;
      return `<tr>
<td>${esc(dayLabel(nextTradingDay(t.timeLimit.after)))}</td><td class="sym">${esc(t.symbol)}</td>
<td><span class="status ${cls}">${label}</span></td>
<td class="num">${filled ? r(res.r) : ""}</td>
<td class="num ${filled ? toneOf(res.pnl) : ""}">${filled ? money(res.pnl) : ""}</td>
<td>${t.action === "buy" ? "Buy" : "Sell short"} ${t.quantity}</td>
<td class="num">${px(t.entry.low)}–${px(t.entry.high)}</td><td class="num">${px(t.stop)}</td>
<td class="num">${t1?.quantity ?? 0} @ ${px(t1?.price ?? 0)} / ${t2?.quantity ?? 0} @ ${px(t2?.price ?? 0)}</td>
<td class="num">${filled && res.fill !== null ? px(res.fill) : ""}</td><td class="num">${filled && res.exit !== null ? px(res.exit) : ""}</td>
</tr>`;
    });
  return `<h2>Paper tickets and the money gate</h2>
<div class="card gate">
<div class="gate-head"><strong>${g.trades} of ${g.needed}</strong> filled paper trades${g.passed ? ' <span class="status hit-target">Gate passed</span>' : ""}</div>
<div class="bar"><span style="width:${(share * 100).toFixed(1)}%"></span></div>
<div class="tiles">
<div class="tile"><div class="label">Average R</div><div class="value ${toneOf(g.avgR)}">${g.avgR === null ? "–" : r(g.avgR)}</div></div>
<div class="tile"><div class="label">Paper P&amp;L</div><div class="value ${g.trades ? toneOf(g.pnl) : ""}">${g.trades ? money(g.pnl) : "–"}</div></div>
<div class="tile"><div class="label">Win rate</div><div class="value">${g.winRate === null ? "–" : `${Math.round(g.winRate * 100)}%`}</div></div>
<div class="tile"><div class="label">Max drawdown</div><div class="value">${g.maxDrawdownPct}%</div></div>
</div>
<p class="sub">${g.passed ? "Every condition is met. Real money stays a decision for a person, placed by hand." : `Still needs: ${esc(g.missing.join("; "))}.`} ${g.working} working, ${g.unfilled} never filled, ${g.cancelled} cancelled.</p>
</div>
${
  rows.length
    ? `<div class="wrap" style="margin-top:12px"><table>
<thead><tr><th>Trade day</th><th>Symbol</th><th>Result</th><th>R</th><th>P&amp;L</th><th>Ticket</th><th>Entry at open</th><th>Stop</th><th>Targets</th><th>Fill</th><th>Exit</th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody></table></div>`
    : `<p class="empty">No paper tickets yet. Each alert files one.</p>`
}`;
}

export function dashboardHtml({
  ideas,
  graded,
  config,
  spy,
  generatedAt,
  tickets = [],
  moonshots = null,
  runs = [],
  ivan = [],
  earnings = null,
}: DashboardInput): string {
  const byId = new Map(graded.map((g) => [g.proposal.id, g]));
  const points = scoreSeries(graded, config, spy);
  const last = points.at(-1);
  const alerts = graded.filter((g) => g.alerted);
  const filled = alerts.filter((g) => g.worst.fill !== null);
  const wins = filled.filter((g) => g.worst.r > 0).length;
  const totalR = alerts.reduce((s, g) => s + g.worst.r, 0);
  const vsSpy = last && last.spy !== null ? last.desk - last.spy : null;

  const tile = (label: string, value: string, tone = "") =>
    `<div class="tile"><div class="label">${label}</div><div class="value ${tone}">${value}</div></div>`;
  const tone = (v: number | null | undefined) =>
    v === null || v === undefined ? "" : v >= 0 ? "pos" : "neg";

  // An open-anchored plan's levels move with the open, so show them as distances from it.
  const levelCells = (p: ProposalRow) => {
    if (p.anchor !== "open")
      return `<td class="num">${px(p.entryLow)}–${px(p.entryHigh)}</td><td class="num">${px(p.stop)}</td>
<td class="num">${px(p.target1)} / ${px(p.target2)}</td>`;
    const off = (x: number) => Math.abs(x - p.entryLow).toFixed(2);
    const [down, up] = p.side === "long" ? ["−", "+"] : ["+", "−"];
    return `<td class="num">At the open</td><td class="num">open ${down} $${off(p.stop)}</td>
<td class="num">open ${up} $${off(p.target1)}</td>`;
  };
  const kind = { alerted: "Alert", vetoed: "Turned down", shadow: "Shadow" } as const;
  // With every liquid stock scanned, shadow ideas pile up: alerts always show, then the latest others.
  const visible = publicIdeas(ideas, generatedAt);
  const sorted = [...visible].sort((a, b) =>
    a.basedOn === b.basedOn ? a.symbol.localeCompare(b.symbol) : b.basedOn.localeCompare(a.basedOn),
  );
  const alertIds = new Set(sorted.filter((p) => p.status === "alerted").map((p) => p.id));
  const others = sorted.filter((p) => !alertIds.has(p.id)).slice(0, IDEA_ROWS);
  const shownIds = new Set([...alertIds, ...others.map((p) => p.id)]);
  const shown = sorted.filter((p) => shownIds.has(p.id));
  const hidden = visible.length - shown.length;
  const rows = shown.map((p) => {
    const g = byId.get(p.id);
    const status = ideaStatus(g?.worst ?? null);
    const cls = status.toLowerCase().replace(/ /g, "-");
    const rCell = g && g.worst.fill !== null ? r(g.worst.r) : "";
    return `<tr class="${p.status}">
<td>${esc(dayLabel(bucketOf(p.id) === "crypto" ? nextDay(p.basedOn) : nextTradingDay(p.basedOn)))}</td><td class="sym">${esc(p.symbol)}</td>
<td><span class="status ${cls}">${status}</span></td>
<td class="num ${rCell ? tone(g?.worst.r) : ""}">${rCell}</td>
<td>${p.side === "long" ? "Long" : "Short"}</td>
${levelCells(p)}
<td>${kind[p.status]}${bucketOf(p.id) === "core" ? "" : ` · ${bucketOf(p.id)}`}</td><td>${esc(p.agent.charAt(0).toUpperCase() + p.agent.slice(1))}</td>
</tr>`;
  });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Desk Paper Journal</title>
<meta name="description" content="Every idea the paper trading desk has logged, its levels and status, and its running score against SPY. Paper only.">
<style>
:root { color-scheme: dark; --bg:#0b0f17; --panel:#111827; --line:#1f2937; --text:#e5e7eb; --muted:#9ca3af;
  --pos:#22c55e; --neg:#ef4444; --entry:#60a5fa; --spy:#9ca3af; --warn:#f59e0b; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--text); font:15px/1.5 Inter, system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width:1100px; margin:0 auto; padding:24px 16px 48px; }
h1 { font-size:26px; margin:0 0 4px; }
h2 { font-size:18px; margin:32px 0 12px; }
.sub { color:var(--muted); margin:0; }
.tiles { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; margin-top:20px; }
.tile { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
.label { color:var(--muted); font-size:13px; }
.value { font-size:24px; font-weight:700; font-variant-numeric:tabular-nums; }
.pos { color:var(--pos); } .neg { color:var(--neg); } .warn { color:var(--warn); }
.card { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; }
svg { width:100%; height:auto; display:block; }
.grid { stroke:var(--line); } .zero { stroke:#374151; stroke-dasharray:4 4; }
.tick { fill:var(--muted); font-size:12px; }
.desk { fill:none; stroke:var(--pos); stroke-width:2.5; } .spy { fill:none; stroke:var(--spy); stroke-width:2; stroke-dasharray:6 4; }
.legend { display:flex; gap:18px; color:var(--muted); font-size:13px; margin-top:8px; }
.legend i { display:inline-block; width:18px; height:3px; vertical-align:middle; margin-right:6px; }
.wrap { overflow-x:auto; border:1px solid var(--line); border-radius:12px; }
table { border-collapse:collapse; width:100%; min-width:860px; font-variant-numeric:tabular-nums; }
th, td { padding:9px 12px; text-align:left; border-bottom:1px solid var(--line); white-space:nowrap; }
th { background:var(--panel); color:var(--muted); font-weight:600; font-size:13px; position:sticky; top:0; }
td.num { text-align:right; } td.sym { font-weight:700; }
tr.vetoed td, tr.shadow td { color:var(--muted); }
.status { padding:2px 9px; border-radius:999px; font-size:13px; font-weight:600; background:var(--line); }
.status.hit-target { background:rgba(34,197,94,.18); color:var(--pos); }
.status.hit-stop { background:rgba(239,68,68,.18); color:var(--neg); }
.status.open { background:rgba(96,165,250,.18); color:var(--entry); }
.status.expired, .status.out-at-time-stop { color:var(--muted); }
.empty { color:var(--muted); }
.gate-head { font-size:16px; }
.bar { height:10px; background:var(--line); border-radius:999px; overflow:hidden; margin:10px 0 4px; }
.bar span { display:block; height:100%; background:var(--entry); }
.gate .tiles { margin-top:12px; }
.status.working { background:rgba(96,165,250,.18); color:var(--entry); }
.status.not-filled, .status.cancelled { color:var(--muted); }
footer { color:var(--muted); font-size:13px; margin-top:28px; }
@media (max-width:600px) { th, td { padding:8px 7px; } .tick { font-size:26px; } .desk { stroke-width:4; } .spy { stroke-width:3; } }
${SITE_NAV_CSS}</style>
</head>
<body>
<main>
<h1>Desk paper journal</h1>
<p class="sub">Every idea the desk has logged. Paper only: no orders are placed. Updated ${esc(generatedAt.toISOString().slice(0, 16).replace("T", " "))} UTC.</p>
<p class="sub"><a href="league.html" style="color:var(--entry)">Strategy league, research scout and changelog →</a> · <a href="lessons.html" style="color:var(--entry)">Lessons learned →</a></p>

<div class="tiles">
${tile("Paper account", last ? pct(last.desk) : "–", tone(last?.desk))}
${tile("SPY, same span", last && last.spy !== null ? pct(last.spy) : "–", tone(last?.spy))}
${tile("Desk vs SPY", vsSpy === null ? "–" : pct(vsSpy), tone(vsSpy))}
${tile("Total R, alerts", alerts.length ? r(totalR) : "–", alerts.length ? tone(totalR) : "")}
${tile("Win rate", filled.length ? `${Math.round((wins / filled.length) * 100)}% of ${filled.length}` : "–")}
</div>

<h2>Running score against SPY</h2>
<div class="card">
${chartSvg(points)}
<div class="legend"><span><i style="background:var(--pos)"></i>Paper account</span><span><i style="background:var(--spy)"></i>SPY</span></div>
</div>

${activitySection(runs, generatedAt)}
${earnings ? `<p class="sub">Earnings blackout: <span class="${earnings.on ? "" : "warn"}">${esc(earnings.note)}</span>. A stock reporting around a session gets no new idea for it.</p>` : ""}

${ticketsSection(tickets, config, spy)}

${bucketsSection(tickets, moonshots, graded)}
${ivanSection(ivanScore(graded, ivan))}

<h2>Every logged idea</h2>
${
  rows.length
    ? `<div class="wrap"><table>
<thead><tr><th>Trade day</th><th>Symbol</th><th>Status</th><th>R</th><th>Side</th><th>Entry</th><th>Stop</th><th>Targets</th><th>Type</th><th>Desk member</th></tr></thead>
<tbody>
${rows.join("\n")}
</tbody></table></div>${hidden > 0 ? `<p class="sub">Every alert is listed, with the latest ${IDEA_ROWS} other ideas; ${hidden} older turned-down and shadow ideas are in the ledger.</p>` : ""}`
    : `<p class="empty">No ideas logged yet. The first morning scan adds them.</p>`
}

<footer>
<p>Alerts count toward the paper account; ideas the Risk Desk turned down and shadow ideas from challenger recipes are graded too but never traded. Each idea is planned from one day's close for the next trading day, its trade day, and graded from that day's bar, the same evening or the next morning. A daily bar can't show whether the high or the low came first, so the grade is the worst case: the stop counts whenever the day reached it. Expired means the stock opened past the entry range or never reached it. Out at time stop means it was still open at the out-by time; the day's close stands in for that price.</p>
<p>Each alert files a broker-neutral paper ticket. The paper engine fills it at the open if the stock opens inside the entry range, or when price first reaches it; sells half at the first target and the rest at the second; and is out at the stop or the time stop. Like the grades, it takes the stop first whenever the day reached it. The money gate counts filled paper tickets only. No ticket is ever sent to a broker.</p>
<p>Not investment advice. Generated by the desk in this repository.</p>
</footer>
</main>
${siteNav("journal")}
</body>
</html>
`;
}

export function buildDashboard(
  ledger: Ledger,
  config: DeskConfig,
  spy: Bar[] | null,
  now = new Date(),
): string {
  return dashboardHtml({
    ideas: ledger.proposals(),
    graded: ledger.graded(),
    config,
    spy,
    generatedAt: now,
    tickets: ledger.tickets(),
    moonshots: lastMoonshots(ledger),
    runs: ledger.lastRuns(),
    ivan: ledger.verdictsBy("ivan"),
    earnings: earningsStatus(ledger),
  });
}

/** The records kept outside the money gate, and Mo's latest short list. */
export function bucketsSection(
  tickets: readonly TicketRow[],
  moon: MoonshotScan | null,
  graded: readonly GradedRow[] = [],
): string {
  // Crypto and futures ideas have no paper ticket: their record is their grades, worst case.
  const gradedRecord = (bucket: "crypto" | "futures"): BucketRecord => {
    const filled = graded.filter(
      (g) => bucketOf(g.proposal.id) === bucket && g.proposal.status === "alerted" && g.worst.fill !== null,
    );
    return {
      bucket,
      trades: filled.length,
      avgR: filled.length ? filled.reduce((sum, g) => sum + g.worst.r, 0) / filled.length : null,
      pnl: filled.reduce((sum, g) => sum + g.worst.pnl, 0),
      working: 0,
      winRate: filled.length ? filled.filter((g) => g.worst.pnl > 0).length / filled.length : null,
    };
  };
  const cell = (b: BucketRecord) =>
    `<div class="tile"><div class="label">${esc(BUCKET_LABEL[b.bucket])}</div><div class="value">${
      b.trades ? `${b.avgR === null ? "–" : r(b.avgR)} <span class="label">avg over ${b.trades}</span>` : "–"
    }</div><div class="label">${b.trades ? `$${b.pnl.toFixed(2)} paper P&amp;L` : "no filled paper trades yet"}${
      b.working ? `, ${b.working} working` : ""
    }</div></div>`;
  const list = moon?.candidates.length
    ? `<div class="wrap"><table>
<thead><tr><th>Symbol</th><th>Score</th><th>Why it's on the list</th></tr></thead>
<tbody>
${moon.candidates
  .map(
    (c) =>
      `<tr><td class="sym">${esc(c.symbol)}</td><td class="num">${c.score.toFixed(2)}</td><td>${esc(c.reasons.join("; "))}</td></tr>`,
  )
  .join("\n")}
</tbody></table></div>
<p class="sub">From Reddit mention counts (ApeWisdom) and FINRA's short-interest file${
        moon.shortDate ? ` of ${esc(moon.shortDate)}` : ""
      }, ${esc(moon.at.slice(0, 16).replace("T", " "))} UTC. A name becomes an idea only on a breakout with a volume surge.</p>`
    : `<p class="empty">No moonshot list yet. The morning scan builds one.</p>`;
  return `<h2>Outside the money gate</h2>
<p class="sub">Intraday ideas and moonshots get paper tickets and grades like every alert, but stay out of the money gate: intraday ideas until they show a record, moonshots always. Crypto ideas (graded on the next UTC day) and futures and commodities (through ETF stand-ins, as no free futures prices exist) are kept apart from the stock account.</p>
<div class="tiles">
${cell(bucketRecord(tickets, "intraday"))}
${cell(bucketRecord(tickets, "moonshot"))}
${cell(gradedRecord("crypto"))}
${cell(gradedRecord("futures"))}
</div>
<h2>Moonshot list (high risk)</h2>
${list}`;
}
