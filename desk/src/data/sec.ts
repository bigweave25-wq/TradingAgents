import type { Ledger } from "../core/db.ts";
import { secFetch } from "../core/guard.ts";

/**
 * The SEC filings library: free, public EDGAR data, read-only. For each alerted stock it lists the 8-Ks
 * (material events: results, deals, officer changes...) and insider Form 4s filed in the last few days,
 * and words the 8-K items in plain English. Code only; an AI seat may add one sentence read from the
 * filing itself (agents/seats.ts, "filings").
 *
 * The SEC asks automated readers to name a contact, so it runs only with SEC_CONTACT_EMAIL set. Without
 * it, alerts go out without the filings line.
 */

export class SecError extends Error {}

type Getter = (url: string) => Promise<Response>;

/** What 8-K item numbers mean, in plain words. */
export const ITEM_WORDS: Record<string, string> = {
  "1.01": "a material agreement",
  "1.02": "an agreement ended",
  "1.03": "bankruptcy",
  "1.05": "a cybersecurity incident",
  "2.01": "an acquisition or sale completed",
  "2.02": "results (earnings)",
  "2.03": "new debt",
  "2.04": "debt accelerated",
  "2.05": "exit or restructuring costs",
  "2.06": "an impairment",
  "3.01": "a listing-rule notice",
  "3.02": "an unregistered share sale",
  "3.03": "shareholder rights changed",
  "4.01": "an auditor change",
  "4.02": "past results no longer reliable",
  "5.01": "a change of control",
  "5.02": "an officer or director change",
  "5.03": "bylaws changed",
  "5.07": "a shareholder vote",
  "7.01": "a disclosure (Reg FD)",
  "8.01": "other events",
};

export interface Filing {
  form: string;
  date: string;
  /** 8-K item numbers, e.g. ["2.02", "9.01"]. */
  items: string[];
  url: string;
}

export interface FilingsNote {
  symbol: string;
  eightKs: Filing[];
  insiderForms: number;
  /** One line for the alert, or null when nothing was filed. */
  line: string | null;
}

const TICKERS_URL = "https://www.sec.gov/files/company_tickers.json";
const TICKERS_KEY = "sec:tickers";

/** The SEC's ticker-to-CIK list, kept in the ledger for a week. */
async function cikFor(symbol: string, ledger: Ledger, get: Getter, now: Date): Promise<number | null> {
  let map: Record<string, number> | null = null;
  try {
    const saved = JSON.parse(ledger.getState(TICKERS_KEY) ?? "null") as {
      at: string;
      map: Record<string, number>;
    } | null;
    if (saved && now.getTime() - Date.parse(saved.at) < 7 * 86_400_000) map = saved.map;
  } catch {
    map = null;
  }
  if (!map) {
    const res = await get(TICKERS_URL);
    if (!res.ok) throw new SecError(`SEC ticker list: HTTP ${res.status}`);
    const body = (await res.json()) as Record<string, { cik_str: number; ticker: string }>;
    map = {};
    for (const row of Object.values(body)) map[row.ticker.toUpperCase()] = row.cik_str;
    ledger.setState(TICKERS_KEY, JSON.stringify({ at: now.toISOString(), map }));
  }
  return map[symbol.toUpperCase().replace("/", "-")] ?? null;
}

/** The filings for one stock since `since` (a date, inclusive). */
export async function recentFilings(
  symbol: string,
  since: string,
  opts: { ledger: Ledger; get: Getter; now?: Date },
): Promise<FilingsNote> {
  const now = opts.now ?? new Date();
  const cik = await cikFor(symbol, opts.ledger, opts.get, now);
  if (cik === null) return { symbol, eightKs: [], insiderForms: 0, line: null };
  const res = await opts.get(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, "0")}.json`);
  if (!res.ok) throw new SecError(`SEC filings for ${symbol}: HTTP ${res.status}`);
  const body = (await res.json()) as {
    filings?: {
      recent?: {
        accessionNumber: string[];
        filingDate: string[];
        form: string[];
        items: string[];
        primaryDocument: string[];
      };
    };
  };
  const r = body.filings?.recent;
  const eightKs: Filing[] = [];
  let insiderForms = 0;
  for (let i = 0; r && i < r.form.length; i++) {
    const date = r.filingDate[i] ?? "";
    if (date < since) continue;
    const form = r.form[i] ?? "";
    if (form === "4") insiderForms++;
    if (form !== "8-K" && form !== "8-K/A") continue;
    const accession = (r.accessionNumber[i] ?? "").replaceAll("-", "");
    eightKs.push({
      form,
      date,
      items: (r.items[i] ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
      url: `https://www.sec.gov/Archives/edgar/data/${cik}/${accession}/${r.primaryDocument[i] ?? ""}`,
    });
  }
  return { symbol, eightKs, insiderForms, line: filingsLine(eightKs, insiderForms) };
}

export function filingsLine(eightKs: readonly Filing[], insiderForms: number): string | null {
  const parts = eightKs.map((f) => {
    const words = f.items.map((i) => ITEM_WORDS[i]).filter(Boolean);
    return `${f.form} on ${f.date}${words.length ? `: ${words.join(", ")}` : ""}`;
  });
  if (insiderForms > 0) parts.push(`${insiderForms} insider Form 4${insiderForms === 1 ? "" : "s"}`);
  return parts.length ? `FILINGS (SEC, last few days): ${parts.join("; ")}.` : null;
}

/** A filing's own text, tags stripped, cut to `max` characters: for the filings seat to read. */
export async function filingText(url: string, get: Getter, max = 12_000): Promise<string> {
  const res = await get(url);
  if (!res.ok) throw new SecError(`SEC document: HTTP ${res.status}`);
  const html = await res.text();
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** The fetcher to use, or null when SEC_CONTACT_EMAIL isn't set. */
export function secGetter(env: NodeJS.ProcessEnv = process.env): Getter | null {
  const contact = (env.SEC_CONTACT_EMAIL ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact)) return null;
  return (url) => secFetch(url, contact);
}
