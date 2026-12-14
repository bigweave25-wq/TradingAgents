import type { GradedRow, Ledger } from "../core/db.ts";
import type { Bar } from "../core/types.ts";
import type { Diagnosis } from "../lab/doctor.ts";
import type { LeagueChange } from "../lab/league.ts";
import type { Health } from "./chief.ts";
import type { ScoutLead } from "./scout.ts";
import { type AiDesk, draftLabel } from "./seats.ts";

/**
 * What seven of the eight seats are asked (Ivan keeps his own, in agents/ivan.ts). Each function builds
 * the facts from the ledger in code, hands them to its seat, and returns the seat's text with its label,
 * or null when the seat is off, over budget, or has nothing to say. Nothing here changes the ledger.
 */

const r2 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

/** Hank's market note for the morning list: SPY's recent closes and its long average. */
export async function hankNote(ai: AiDesk, spy: readonly Bar[], days: number): Promise<string | null> {
  if (spy.length < days) return null;
  const closes = spy.slice(-days).map((b) => b.close);
  const average = closes.reduce((a, b) => a + b, 0) / closes.length;
  const last20 = spy
    .slice(-20)
    .map((b) => `${b.date} c${b.close} v${b.volume}`)
    .join("\n");
  const text = await ai.write(
    "hank",
    "You are Hank, the market-mood reader on a small paper day-trading desk. Write two plain sentences on the market's mood for today's trader: trend, how stretched or calm it looks, and what that means for day trades. No predictions of price.",
    `SPY last close ${spy.at(-1)?.close}, its ${days}-day average ${average.toFixed(2)}.\nLast 20 sessions (date close volume):\n${last20}`,
  );
  return text ? `${draftLabel("hank")}: ${text}` : null;
}

/** The filings reader: one sentence from a fresh 8-K's own text. */
export async function filingsNote(ai: AiDesk, symbol: string, filing: string): Promise<string | null> {
  const text = await ai.write(
    "filings",
    "You read SEC 8-K filings for a paper day-trading desk. In one sentence under 200 characters, say what the filing reports and whether it could move the stock today. If the text is only exhibits or boilerplate, say so.",
    `Stock: ${symbol}\nFiling text (start):\n${filing}`,
  );
  return text ? `${draftLabel("filings")}: ${text}` : null;
}

/** The daily recap: the day's graded ideas, after the close. */
export async function recapNote(ai: AiDesk, graded: readonly GradedRow[]): Promise<string | null> {
  if (graded.length === 0) return null;
  const rows = graded
    .map(
      (g) =>
        `${g.proposal.symbol} ${g.proposal.side} (${g.alerted ? "alerted" : "not alerted"}, ${g.proposal.recipeId.split("@")[0]}): ${g.worst.status}, ${r2(g.worst.r)}`,
    )
    .join("\n");
  const text = await ai.write(
    "recap",
    "You write the evening recap for a small paper day-trading desk. In three short sentences: how the day's ideas did, what stood out, and one thing to watch tomorrow. Results are graded worst-case in R (multiples of the planned risk).",
    `Today's graded ideas:\n${rows}`,
  );
  return text ? `${draftLabel("recap")}: ${text}` : null;
}

/** The Doctor explains a diagnosis the code made. */
export async function doctorNote(ai: AiDesk, d: Diagnosis): Promise<string | null> {
  const tries = d.tries
    .map((t) => `${t.change}: ${t.trades} trades, ${t.avgR === null ? "n/a" : r2(t.avgR)}`)
    .join("\n");
  const text = await ai.write(
    "doctor",
    "You are the Doctor on a paper trading desk. A strategy was benched for losing. The code replayed its recent trades as they were and with one setting changed at a time. In one short paragraph, explain in plain words what the numbers suggest is wrong and what the School should test. Remind the reader this is in-sample until tested on new data.",
    `Strategy ${d.name}, ${d.from} to ${d.to}.\nAs it is: ${d.asIs.trades} trades, ${d.asIs.avgR === null ? "n/a" : r2(d.asIs.avgR)}.\nOne change at a time:\n${tries}\nCode's verdict: ${d.summary}.`,
  );
  return text ? `${draftLabel("doctor")}: ${text}` : null;
}

/** The Coach: your taps against how the ideas did. Private: phone only, never the dashboard. */
export async function coachNote(ai: AiDesk, ledger: Ledger, since: string): Promise<string | null> {
  const rows = ledger
    .graded({ alertedOnly: true })
    .filter((g) => g.worst.tradeDate >= since)
    .map((g) => {
      const tap = ledger.userAction(`alert:${g.proposal.id}`);
      const mine = !tap
        ? "no tap"
        : tap.action === "paper_trade"
          ? "paper traded"
          : `passed${tap.note ? ` (${tap.note})` : ""}`;
      return `${g.proposal.symbol} ${g.proposal.side}: you ${mine}; the idea ${g.worst.status}, ${r2(g.worst.r)}`;
    });
  if (rows.length === 0) return null;
  const text = await ai.write(
    "coach",
    "You are the Coach on a paper trading desk. The trader taps Paper trade it or Pass on each alert. Looking at the week's taps against how each idea did, write a short, kind, honest note: patterns in what they passed on or took, and one habit to try next week. Never tell them to trade real money.",
    `This week's alerts:\n${rows.join("\n")}`,
  );
  return text ? `${draftLabel("coach")}: ${text}` : null;
}

/** The scout writer: the week's leads in plain words. */
export async function scoutNote(ai: AiDesk, leads: readonly ScoutLead[]): Promise<string | null> {
  if (leads.length === 0) return null;
  const text = await ai.write(
    "scout",
    "You summarize new open-source trading repositories and research papers for a small paper trading desk. In a short paragraph, say which one or two look worth a person's time and why, and which look like hype. The desk never installs anything on its own.",
    leads.map((l) => `${l.source}: ${l.title} (${l.note}) ${l.url}\n${l.summary}`).join("\n\n"),
  );
  return text ? `${draftLabel("scout")}: ${text}` : null;
}

/** The Chief's weekly memo, from the health report and the week's league calls. */
export async function chiefMemo(
  ai: AiDesk,
  health: Health,
  changes: readonly LeagueChange[],
  notes: readonly string[],
): Promise<string | null> {
  const text = await ai.write(
    "chief",
    "You are the Chief of a small paper day-trading desk, writing the owner's one-page weekly memo. Sections: how the desk is running, progress to the 50-trade gate, what the league and the self-review changed, and at most three things that need the owner. Plain words, short. Anything that costs money, changes a rule or touches real trading is the owner's call; say so.",
    [
      `Health: ${JSON.stringify(health)}`,
      `League calls this week:\n${changes.map((c) => `${c.name} ${c.action}: ${c.reason}`).join("\n") || "none"}`,
      `Other notes:\n${notes.join("\n") || "none"}`,
    ].join("\n\n"),
    4_000,
  );
  return text ? `${draftLabel("chief")}:\n${text}` : null;
}
