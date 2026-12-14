import type { Ledger } from "../core/db.ts";
import { scoutFetch } from "../core/guard.ts";

/** A lead the research scout found: something for a person to read, never code the desk runs. */
export interface ScoutLead {
  source: "github" | "arxiv";
  title: string;
  url: string;
  summary: string;
  /** Stars for a repository, or the publication date for a paper. */
  note: string;
}

type Fetcher = (url: string, headers?: Record<string, string>) => Promise<Response>;

const GITHUB_QUERIES = ["trading strategy backtest", "algorithmic trading walk-forward", "llm trading agent"];
const ARXIV_QUERY = "cat:q-fin.TR OR (cat:q-fin.PM AND abs:backtest)";

const clip = (s: string, n = 200) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** Active, well-starred repositories pushed in the last month, for each of a few searches. */
export async function githubLeads(
  fetcher: Fetcher = scoutFetch,
  now = new Date(),
  token?: string,
): Promise<ScoutLead[]> {
  const since = new Date(now.getTime() - 30 * 86_400_000).toISOString().slice(0, 10);
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "desk-scout",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const leads: ScoutLead[] = [];
  for (const q of GITHUB_QUERIES) {
    const query = encodeURIComponent(`${q} stars:>200 pushed:>=${since}`);
    const res = await fetcher(
      `https://api.github.com/search/repositories?q=${query}&sort=stars&order=desc&per_page=5`,
      headers,
    );
    if (!res.ok) throw new Error(`GitHub search answered ${res.status}`);
    const body = (await res.json()) as {
      items?: { full_name: string; html_url: string; description: string | null; stargazers_count: number }[];
    };
    for (const r of body.items ?? [])
      leads.push({
        source: "github",
        title: r.full_name,
        url: r.html_url,
        summary: clip(r.description ?? ""),
        note: `${r.stargazers_count.toLocaleString("en-US")} stars`,
      });
  }
  return leads;
}

/** The newest trading papers on arXiv. */
export async function arxivLeads(fetcher: Fetcher = scoutFetch, max = 8): Promise<ScoutLead[]> {
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(ARXIV_QUERY)}&sortBy=submittedDate&sortOrder=descending&max_results=${max}`;
  const res = await fetcher(url);
  if (!res.ok) throw new Error(`arXiv answered ${res.status}`);
  const xml = await res.text();
  const tag = (entry: string, name: string) =>
    new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(entry)?.[1]?.trim() ?? "";
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map((m) => {
    const e = m[1] ?? "";
    return {
      source: "arxiv" as const,
      title: clip(tag(e, "title"), 160),
      url: tag(e, "id").replace(/^http:/, "https:"),
      summary: clip(tag(e, "summary")),
      note: tag(e, "published").slice(0, 10),
    };
  });
}

const SEEN = "scout:seen";
const LAST = "scout:last";

/**
 * The weekly scout: new leads only (a lead is listed once), saved for the dashboard. It suggests; a
 * person decides what, if anything, becomes a recipe.
 */
export async function scout(
  ledger: Ledger,
  opts: { fetcher?: Fetcher; now?: Date; token?: string } = {},
): Promise<{ leads: ScoutLead[]; errors: string[] }> {
  const errors: string[] = [];
  const found: ScoutLead[] = [];
  try {
    found.push(...(await githubLeads(opts.fetcher, opts.now, opts.token)));
  } catch (error) {
    errors.push(`github: ${(error as Error).message}`);
  }
  try {
    found.push(...(await arxivLeads(opts.fetcher)));
  } catch (error) {
    errors.push(`arxiv: ${(error as Error).message}`);
  }
  const seen = new Set<string>(JSON.parse(ledger.getState(SEEN) || "[]") as string[]);
  const fresh = found.filter((l, i) => !seen.has(l.url) && found.findIndex((x) => x.url === l.url) === i);
  for (const l of fresh) seen.add(l.url);
  ledger.setState(SEEN, JSON.stringify([...seen]));
  ledger.setState(LAST, JSON.stringify({ at: (opts.now ?? new Date()).toISOString(), leads: fresh }));
  return { leads: fresh, errors };
}

export function lastScout(ledger: Ledger): { at: string; leads: ScoutLead[] } | null {
  const raw = ledger.getState(LAST);
  return raw ? (JSON.parse(raw) as { at: string; leads: ScoutLead[] }) : null;
}

/** The scout's list as a short phone message. */
export function scoutText(leads: readonly ScoutLead[]): string {
  if (leads.length === 0) return "RESEARCH SCOUT: nothing new this week.";
  return [
    "RESEARCH SCOUT: new this week, for you to look at. Nothing is added to the desk unless you say so.",
    ...leads.slice(0, 10).map((l) => `• ${l.title} (${l.note})\n  ${l.url}`),
  ].join("\n");
}
