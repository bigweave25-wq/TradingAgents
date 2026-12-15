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

export type Getter = (url: string) => Promise<Response>;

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

interface Recent {
  accessionNumber: string[];
  filingDate: string[];
  form: string[];
  items: string[];
  primaryDocument: string[];
}

/** A company's recent filings list (about its last thousand filings), or null for an unknown ticker. */
async function submissions(
  symbol: string,
  opts: { ledger: Ledger; get: Getter; now?: Date },
): Promise<{ cik: number; recent: Recent | null; sic: string | null } | null> {
  const cik = await cikFor(symbol, opts.ledger, opts.get, opts.now ?? new Date());
  if (cik === null) return null;
  const res = await opts.get(`https://data.sec.gov/submissions/CIK${String(cik).padStart(10, "0")}.json`);
  if (!res.ok) throw new SecError(`SEC filings for ${symbol}: HTTP ${res.status}`);
  const body = (await res.json()) as { filings?: { recent?: Recent }; sic?: string };
  return { cik, recent: body.filings?.recent ?? null, sic: body.sic ? String(body.sic) : null };
}

/**
 * A stock's sector: the first two digits of its SEC industry code (SIC "major group", about 80 of them),
 * kept in the ledger for good. "" when the SEC has none (funds, some foreign listings, tickers it
 * doesn't know), so no lookup is spent on it twice. A failed request throws and is tried again later.
 */
export async function sectorOf(
  symbol: string,
  opts: { ledger: Ledger; get: Getter; now?: Date },
): Promise<string> {
  const key = `sector:${symbol.toUpperCase()}`;
  const saved = opts.ledger.getState(key);
  if (saved !== null) return saved;
  const found = await submissions(symbol, opts);
  const sector = found?.sic ? found.sic.slice(0, 2) : "";
  opts.ledger.setState(key, sector);
  return sector;
}

/** The sector already saved for a stock, without asking the SEC. */
export const savedSector = (ledger: Ledger, symbol: string): string | null =>
  ledger.getState(`sector:${symbol.toUpperCase()}`);

const archiveUrl = (cik: number, accession: string, doc: string) =>
  `https://www.sec.gov/Archives/edgar/data/${cik}/${accession.replaceAll("-", "")}/${doc}`;

/** The filings for one stock since `since` (a date, inclusive). */
export async function recentFilings(
  symbol: string,
  since: string,
  opts: { ledger: Ledger; get: Getter; now?: Date },
): Promise<FilingsNote> {
  const found = await submissions(symbol, opts);
  if (!found) return { symbol, eightKs: [], insiderForms: 0, line: null };
  const { cik, recent: r } = found;
  const eightKs: Filing[] = [];
  let insiderForms = 0;
  for (let i = 0; r && i < r.form.length; i++) {
    const date = r.filingDate[i] ?? "";
    if (date < since) continue;
    const form = r.form[i] ?? "";
    if (form === "4") insiderForms++;
    if (form !== "8-K" && form !== "8-K/A") continue;
    eightKs.push({
      form,
      date,
      items: (r.items[i] ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean),
      url: archiveUrl(cik, r.accessionNumber[i] ?? "", r.primaryDocument[i] ?? ""),
    });
  }
  return { symbol, eightKs, insiderForms, line: filingsLine(eightKs, insiderForms) };
}

/** One open-market trade from a Form 4: P is a purchase, S a sale. */
export interface InsiderTrade {
  code: string;
  shares: number;
  price: number;
}

/**
 * The non-derivative transactions in a Form 4's XML. Only the transaction code, shares and price are
 * read; grants (A), exercises (M), tax withholding (F) and gifts (G) are kept so the caller can skip them.
 */
export function parseForm4(xml: string): InsiderTrade[] {
  const out: InsiderTrade[] = [];
  const num = (block: string, tag: string) => {
    const m = new RegExp(`<${tag}>\\s*<value>\\s*([0-9.]+)\\s*</value>`).exec(block);
    return m ? Number(m[1]) : 0;
  };
  for (const m of xml.matchAll(/<nonDerivativeTransaction>([\s\S]*?)<\/nonDerivativeTransaction>/g)) {
    const block = m[1] ?? "";
    const code = /<transactionCode>\s*([A-Z])\s*<\/transactionCode>/.exec(block)?.[1];
    if (code)
      out.push({
        code,
        shares: num(block, "transactionShares"),
        price: num(block, "transactionPricePerShare"),
      });
  }
  return out;
}

/** Open-market insider buys and sales in dollars: P buys, S sales, every other code left out. */
export function insiderSummary(trades: readonly InsiderTrade[]): {
  buys: number;
  sells: number;
  netDollars: number;
} {
  let buys = 0;
  let sells = 0;
  let net = 0;
  for (const t of trades) {
    const value = Math.abs(t.shares) * t.price;
    if (t.code === "P") {
      buys++;
      net += value;
    } else if (t.code === "S") {
      sells++;
      net -= value;
    }
  }
  return { buys, sells, netDollars: Math.round(net * 100) / 100 };
}

/** A quarterly reporter's gap runs about 91 days; outside this range there's no pattern to trust. */
const GAP = { min: 70, max: 120 };

/**
 * The next earnings date estimated from past 8-K item 2.02 (results) filing dates: the last one plus
 * the median gap between them. Null with fewer than three, or when the gaps aren't quarterly.
 */
export function estimateNextEarnings(
  dates: readonly string[],
  today: string,
): { date: string; basis: string } | null {
  const past = [...new Set(dates.filter((d) => d <= today))].sort().slice(-8);
  if (past.length < 3) return null;
  const day = (d: string) => Date.parse(`${d}T12:00:00Z`) / 86_400_000;
  const gaps = past
    .slice(1)
    .map((d, i) => day(d) - day(past[i] as string))
    .sort((a, b) => a - b);
  const mid = gaps.length / 2;
  const gap = Math.round(
    gaps.length % 2
      ? (gaps[Math.floor(mid)] as number)
      : ((gaps[mid - 1] as number) + (gaps[mid] as number)) / 2,
  );
  if (gap < GAP.min || gap > GAP.max) return null;
  let next = day(past.at(-1) as string) + gap;
  while (next < day(today) - 7) next += gap;
  return {
    date: new Date(next * 86_400_000).toISOString().slice(0, 10),
    basis: `${past.length} past 8-K item 2.02 filings, every ${gap} days`,
  };
}

/**
 * Insider trades over the last `days` and the estimated next earnings date, for one stock, from the
 * same free SEC data as the filings line. Reads at most `maxForms` Form 4s.
 */
export async function stockCatalysts(
  symbol: string,
  today: string,
  opts: { ledger: Ledger; get: Getter; now?: Date; days?: number; maxForms?: number },
): Promise<{
  insiders: { buys: number; sells: number; netDollars: number };
  nextEarnings?: { date: string; basis: string };
} | null> {
  const found = await submissions(symbol, opts);
  if (!found) return null;
  const { cik, recent: r } = found;
  const since = new Date(Date.parse(`${today}T12:00:00Z`) - (opts.days ?? 30) * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const results: string[] = [];
  const trades: InsiderTrade[] = [];
  let read = 0;
  for (let i = 0; r && i < r.form.length; i++) {
    const form = r.form[i] ?? "";
    const date = r.filingDate[i] ?? "";
    if (form === "8-K" && (r.items[i] ?? "").split(",").some((x) => x.trim() === "2.02")) results.push(date);
    if (form !== "4" || date < since || read >= (opts.maxForms ?? 10)) continue;
    // The listed document is the rendered page (xslF345X05/...); the raw XML has the same name one level up.
    const doc = (r.primaryDocument[i] ?? "").split("/").at(-1) ?? "";
    if (!doc.endsWith(".xml")) continue;
    read++;
    const res = await opts.get(archiveUrl(cik, r.accessionNumber[i] ?? "", doc));
    if (res.ok) trades.push(...parseForm4(await res.text()));
  }
  const next = estimateNextEarnings(results, today);
  return { insiders: insiderSummary(trades), ...(next ? { nextEarnings: next } : {}) };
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
