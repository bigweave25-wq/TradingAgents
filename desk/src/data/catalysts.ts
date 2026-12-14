import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { addDays } from "../core/calendar.ts";
import { DESK_ROOT } from "../core/config.ts";
import type { Ledger } from "../core/db.ts";
import { stockCatalysts } from "./sec.ts";

/**
 * Catalysts from SEC filings, read once a day in the evening run by the desk's one SEC reader
 * (data/sec.ts, free EDGAR data): open-market insider buys and sales from Form 4s, and an estimated next
 * earnings date from past 8-K item 2.02 filings. Kept in data/catalysts.json for the next runs; without
 * the file, or when it's old, nothing changes.
 */

export interface SymbolCatalysts {
  insiders?: { buys: number; sells: number; netDollars: number };
  nextEarnings?: { date: string; basis: string };
}

export interface Catalysts {
  asOf: string;
  symbols: Record<string, SymbolCatalysts>;
}

export const CATALYSTS_PATH = join(DESK_ROOT, "data", "catalysts.json");
/** Older than this, the file is ignored. */
const FRESH_DAYS = 4;

/** The catalysts file when it was written in the last few days before `today`, else null. */
export function loadCatalysts(today: string, path = CATALYSTS_PATH): Catalysts | null {
  try {
    const c = JSON.parse(readFileSync(path, "utf8")) as Catalysts;
    if (typeof c?.asOf !== "string" || typeof c.symbols !== "object" || c.symbols === null) return null;
    return c.asOf <= today && c.asOf >= addDays(today, -FRESH_DAYS) ? c : null;
  } catch {
    return null;
  }
}

const dollars = (x: number) => {
  const a = Math.abs(x);
  return a >= 1e6 ? `$${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `$${Math.round(a / 1e3)}K` : `$${Math.round(a)}`;
};

/** One line for an alert, or null when insiders made no open-market trades. */
export function insiderLine(c: SymbolCatalysts | undefined): string | null {
  const i = c?.insiders;
  if (!i || i.buys + i.sells === 0) return null;
  const net =
    i.netDollars === 0 ? "net even" : `net ${dollars(i.netDollars)} ${i.netDollars > 0 ? "bought" : "sold"}`;
  return `INSIDERS (Form 4, 30 days, open market): ${i.buys} ${i.buys === 1 ? "buy" : "buys"}, ${i.sells} ${i.sells === 1 ? "sale" : "sales"}, ${net}.`;
}

/**
 * Stocks whose estimated next report falls within two days of the window from `from` to `to`. A backup
 * for the Alpha Vantage calendar: a stock the calendar already covers (`known`) is left to it.
 */
export function estimatedEarnings(
  c: Catalysts | null,
  from: string,
  to: string,
  known: ReadonlyMap<string, string> = new Map(),
): Map<string, string> {
  const out = new Map<string, string>();
  if (!c) return out;
  const lo = addDays(from, -2);
  const hi = addDays(to, 2);
  for (const [symbol, s] of Object.entries(c.symbols)) {
    const d = s.nextEarnings?.date;
    if (!d || known.has(symbol) || d < lo || d > hi) continue;
    out.set(symbol, `may report earnings around ${d} (estimated from ${s.nextEarnings?.basis})`);
  }
  return out;
}

/** Most stocks read per evening, so the SEC's fair-access limit is never near. */
export const CATALYST_SYMBOLS = 60;

/**
 * Reads the catalysts for `symbols` (plain tickers only) and writes the file, once a day: a second
 * evening run finds today's file and stops. Requests are spaced about 9 a second, under the SEC's 10.
 */
export async function refreshCatalysts(opts: {
  ledger: Ledger;
  symbols: readonly string[];
  get: (url: string) => Promise<Response>;
  today: string;
  path?: string;
  pause?: (ms: number) => Promise<void>;
}): Promise<string> {
  const path = opts.path ?? CATALYSTS_PATH;
  if (loadCatalysts(opts.today, path)?.asOf === opts.today) return "already read today";
  const pause = opts.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const get = async (url: string) => {
    await pause(110);
    return opts.get(url);
  };
  const symbols = [...new Set(opts.symbols)].filter((s) => /^[A-Z]{1,5}$/.test(s)).slice(0, CATALYST_SYMBOLS);
  const found: Record<string, SymbolCatalysts> = {};
  let skipped = 0;
  for (const symbol of symbols) {
    try {
      const c = await stockCatalysts(symbol, opts.today, { ledger: opts.ledger, get, maxForms: 8 });
      if (c) found[symbol] = c;
    } catch {
      skipped++;
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ asOf: opts.today, symbols: found })}\n`);
  return `${Object.keys(found).length} stocks read${skipped ? `, ${skipped} skipped` : ""}`;
}
