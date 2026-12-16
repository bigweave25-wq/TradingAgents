import type { GradedRow } from "../core/db.ts";
import type { LeagueChange } from "../lab/league.ts";
import type { Health } from "./chief.ts";
import { type AiDesk, draftLabel, SEATS, SPECIALISTS, type Specialist } from "./seats.ts";

/**
 * What the agents are asked (Ivan keeps his own, in agents/ivan.ts). The code builds the facts from the
 * ledger, the agents write or vote, and the code keeps score. Each function returns null (or no votes)
 * when its agent is off, over budget or has nothing to say. Nothing here changes the ledger.
 */

const r2 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One idea put to the desk, as the alert reads, with the specialist that owns its strategy. */
export interface DebateIdea {
  proposalId: string;
  symbol: string;
  side: "long" | "short";
  owner: Specialist;
  text: string;
}

export interface Vote {
  seat: Specialist;
  proposalId: string;
  vote: "take" | "pass";
  /** 1 (unsure) to 5 (strong). */
  conviction: number;
  why: string;
}

/** Each specialist's facts for a debate: its book (strategies and their records) and its voting record. */
export type Briefs = Partial<Record<Specialist, string>>;

/** Pulls the votes out of a specialist's reply; anything malformed is dropped, never guessed. */
export function parseVotes(seat: Specialist, reply: string, ids: ReadonlySet<string>): Vote[] {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return [];
  let body: unknown;
  try {
    body = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return [];
  }
  const raw = (body as { votes?: unknown }).votes;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: Vote[] = [];
  for (const v of raw as Record<string, unknown>[]) {
    const id = String(v?.id ?? "");
    if (!ids.has(id) || seen.has(id) || (v.vote !== "take" && v.vote !== "pass")) continue;
    seen.add(id);
    const conviction = Math.min(5, Math.max(1, Math.round(Number(v.conviction) || 1)));
    out.push({ seat, proposalId: id, vote: v.vote, conviction, why: short(String(v.why ?? "").trim(), 140) });
  }
  return out;
}

/**
 * The desk debate: every specialist sees every idea in the batch (with Ivan's case against already on
 * each alert), its own book and its own voting record, and votes take or pass with a conviction and a
 * reason. One call per specialist per batch. The votes are shown and scored; they decide nothing.
 */
export async function debate(ai: AiDesk, ideas: readonly DebateIdea[], briefs: Briefs): Promise<Vote[]> {
  if (ideas.length === 0) return [];
  const ids = new Set(ideas.map((i) => i.proposalId));
  const table = ideas
    .map((i) => `id: ${i.proposalId}\nowner: ${SEATS[i.owner].title}\n${short(i.text, 1_800)}`)
    .join("\n\n---\n\n");
  const votes: Vote[] = [];
  for (const seat of SPECIALISTS) {
    if (!ai.allowed(seat)) continue;
    const reply = await ai.write(
      seat,
      `You are ${SEATS[seat].title}, one of six strategy specialists on a small paper-trading desk; you own ${SEATS[seat].book}. The desk is debating today's ideas before they go to the trader. Vote on every idea from your specialty's point of view: "take" or "pass", conviction 1 to 5, and one short reason (under 120 characters) a trader can use. Ideas from your own book deserve no favours: your record below shows how your past votes did, so correct for your own bias. Reply with JSON only: {"votes":[{"id":"...","vote":"take","conviction":3,"why":"..."}]}`,
      `Your book and record:\n${briefs[seat] ?? "(no record yet)"}\n\nToday's ideas:\n\n${table}`,
      2_000,
    );
    if (reply) votes.push(...parseVotes(seat, reply, ids));
  }
  return votes;
}

/** The tally for one idea, for its alert: counts, then the owner's vote and the strongest dissent. */
export function voteLine(
  votes: readonly Vote[],
  idea: Pick<DebateIdea, "proposalId" | "owner">,
  weights: Partial<Record<Specialist, number>> = {},
): string | null {
  const mine = votes.filter((v) => v.proposalId === idea.proposalId);
  if (mine.length === 0) return null;
  const take = mine.filter((v) => v.vote === "take");
  const pass = mine.filter((v) => v.vote === "pass");
  const name = (v: Vote) => SEATS[v.seat].title.split(",")[0];
  const say = (v: Vote) => `${name(v)} ${v.vote} ${v.conviction}/5: ${v.why}`;
  const owner = mine.find((v) => v.seat === idea.owner);
  const dissent = [...(owner?.vote === "take" ? pass : take)]
    .filter((v) => v.seat !== idea.owner)
    .sort((a, b) => b.conviction - a.conviction)[0];
  const w = (xs: readonly Vote[]) => xs.reduce((a, v) => a + (weights[v.seat] ?? 1) * (v.conviction / 5), 0);
  const total = w(take) + w(pass);
  // Shown once any seat has earned a different say; with even weights the counts say it all.
  const earned = Object.values(weights).some((x) => x !== undefined && x !== 1);
  const share = earned && total > 0 ? Math.round((100 * w(take)) / total) : null;
  const parts = [
    `DESK VOTE (AI): ${take.length} take, ${pass.length} pass${share === null ? "" : `; ${share}% take, weighted by record`}.`,
  ];
  if (owner) parts.push(`Owner ${say(owner)}.`);
  if (dissent) parts.push(`${owner ? "Strongest dissent" : "Strongest view"}: ${say(dissent)}.`);
  return parts.join(" ");
}

/** The Chief's evening recap: the day's graded ideas. */
export async function recapNote(ai: AiDesk, graded: readonly GradedRow[]): Promise<string | null> {
  if (graded.length === 0) return null;
  const rows = graded
    .map(
      (g) =>
        `${g.proposal.symbol} ${g.proposal.side} (${g.alerted ? "alerted" : "not alerted"}, ${g.proposal.recipeId.split("@")[0]}): ${g.worst.status}, ${r2(g.worst.r)}`,
    )
    .join("\n");
  const text = await ai.write(
    "chief",
    "You are Helm, the Captain of a small paper day-trading desk, writing the evening recap. In three short sentences: how the day's ideas did, what stood out, and one thing to watch tomorrow. Results are graded worst-case in R (multiples of the planned risk).",
    `Today's graded ideas:\n${rows}`,
  );
  return text ? `${draftLabel("chief")}, recap: ${text}` : null;
}

/** A specialist's weekly note on its own book: its strategies, the challengers, any bench or diagnosis. */
export async function bookNote(ai: AiDesk, seat: Specialist, facts: string): Promise<string | null> {
  const text = await ai.write(
    seat,
    `You are ${SEATS[seat].title}, a strategy specialist on a paper-trading desk. Write your weekly note on your book in at most four short sentences: how your strategies did, whether a challenger is close to beating your champion, what any Doctor diagnosis says, and how good your own votes were. The code promotes and benches by its own tests; you can only recommend, and say plainly when the sample is too small to judge.`,
    facts,
  );
  return text ? `${draftLabel(seat)}: ${text}` : null;
}

/** The Chief's weekly memo, from the health report, the week's league calls and the desk's notes. */
export async function chiefMemo(
  ai: AiDesk,
  health: Health,
  changes: readonly LeagueChange[],
  notes: readonly string[],
): Promise<string | null> {
  const text = await ai.write(
    "chief",
    "You are Helm, the Captain of a small paper trading desk, writing the owner's one-page weekly memo. Sections: how the desk is running, progress to the 50-trade gate, what the league, the self-review and the specialists' votes showed, what the owner's taps suggest (kindly), and at most three things that need the owner. Plain words, short. Anything that costs money, changes a rule or touches real trading is the owner's call; say so.",
    [
      `Health: ${JSON.stringify(health)}`,
      `League calls this week:\n${changes.map((c) => `${c.name} ${c.action}: ${c.reason}`).join("\n") || "none"}`,
      `Other notes:\n${notes.join("\n") || "none"}`,
    ].join("\n\n"),
    4_000,
  );
  return text ? `${draftLabel("chief")}, weekly memo:\n${text}` : null;
}
