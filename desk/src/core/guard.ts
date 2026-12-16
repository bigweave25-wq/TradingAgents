// The paper-only guard. The desk sends alerts and never trades: every network request it makes goes
// through `dataFetch`, which allows only GET requests to market data hosts, or `alertFetch`, which
// allows only the few Telegram bot calls phone alerts need. No broker trading host is on either
// list, and test/guard.test.ts (npm run test:desk) fails if order code appears anywhere in the desk.

import { DataError } from "../data/provider.ts";

/** Hosts the desk may read from. Market data only: no host here can take an order. */
export const DATA_HOSTS: ReadonlySet<string> = new Set(["api.tauric.ai", "data.alpaca.markets"]);

export class GuardError extends Error {}

/** Throws unless the request is a GET to a data host. */
export function checkRequest(url: string, method = "GET"): URL {
  const parsed = new URL(url);
  if (method.toUpperCase() !== "GET") {
    throw new GuardError(`paper-only guard: ${method} ${parsed.host} refused; the desk only reads data`);
  }
  if (parsed.protocol !== "https:" || !DATA_HOSTS.has(parsed.host)) {
    throw new GuardError(`paper-only guard: ${parsed.host} is not a market data host the desk may call`);
  }
  return parsed;
}

/**
 * Every request gives up after this long, so a stalled server can't hold a job until GitHub kills it.
 * Telegram gets longer: the tap listener long-polls for up to 50 seconds.
 */
export const REQUEST_TIMEOUT_MS = 60_000;
export const ALERT_TIMEOUT_MS = 90_000;
const limit = (ms = REQUEST_TIMEOUT_MS) => AbortSignal.timeout(ms);

/**
 * The run's whole data deadline. Each request has its own limit, but the data code retries, and over a
 * long watch list a stalled server could still hold the job until GitHub kills it at 15 minutes. After
 * this many timeouts in a row, every further data request this run fails at once, and the run ends red
 * (dataStall, read by the CLI at the end).
 */
export const MAX_TIMEOUTS_IN_A_ROW = 3;
let timeoutsInARow = 0;

/**
 * Thrown by dataFetch once the data server has timed out MAX_TIMEOUTS_IN_A_ROW times in a row. It is a
 * DataError, so every caller records missing data and goes on, as for any other data failure.
 */
export class DataStalledError extends DataError {}

/** Why this run stopped asking for data, or null. */
export function dataStall(): string | null {
  return timeoutsInARow >= MAX_TIMEOUTS_IN_A_ROW
    ? `the data server timed out ${MAX_TIMEOUTS_IN_A_ROW} times in a row, so this run stopped asking it for data`
    : null;
}

/** For tests: a fresh run. */
export function resetDataStall(): void {
  timeoutsInARow = 0;
}

/** `fetch` for the desk: GET only, data hosts only. */
export async function dataFetch(url: string, headers: Record<string, string> = {}): Promise<Response> {
  checkRequest(url, "GET");
  const stalled = dataStall();
  if (stalled) throw new DataStalledError(stalled);
  try {
    const response = await fetch(url, { method: "GET", headers, signal: limit() });
    timeoutsInARow = 0;
    return response;
  } catch (error) {
    if ((error as Error).name === "TimeoutError") timeoutsInARow++;
    throw error;
  }
}

/**
 * The phone-alert host and the only bot calls the desk makes there: who am I, read taps and replies,
 * send text or a chart card, acknowledge a tap, and swap an alert's buttons once you've chosen.
 */
export const ALERT_HOST = "api.telegram.org";
export const ALERT_METHODS: ReadonlySet<string> = new Set([
  "getMe",
  "getUpdates",
  "sendMessage",
  "answerCallbackQuery",
  "editMessageReplyMarkup",
  "sendPhoto",
]);

/**
 * The bot calls that may POST: a chart card is a file upload, which GET can't carry, and a long text
 * message would make the URL too long.
 */
export const ALERT_POST_METHODS: ReadonlySet<string> = new Set(["sendPhoto", "sendMessage"]);

/** Throws unless the request is one of the allowed Telegram bot calls: GET, or POST for those two. */
export function checkAlertRequest(url: string, method = "GET"): URL {
  const parsed = new URL(url);
  const call = /^\/bot[^/]+\/([A-Za-z]+)$/.exec(parsed.pathname)?.[1];
  if (parsed.protocol !== "https:" || parsed.host !== ALERT_HOST || !call || !ALERT_METHODS.has(call)) {
    throw new GuardError(`paper-only guard: ${call ?? "that call"} is not a Telegram call the desk may make`);
  }
  const verb = method.toUpperCase();
  if (verb !== "GET" && !(verb === "POST" && ALERT_POST_METHODS.has(call))) {
    throw new GuardError(`paper-only guard: ${method} ${call} refused`);
  }
  return parsed;
}

/** What a bot call may carry: a photo upload, or a text message's fields as a form. */
export interface AlertInit {
  method?: string;
  body?: FormData | string;
  headers?: Record<string, string>;
}

/** `fetch` for phone alerts: the Telegram bot calls above only, GET except a text message or a photo. */
export function alertFetch(url: string, init: AlertInit = {}): Promise<Response> {
  const method = init.method ?? "GET";
  checkAlertRequest(url, method);
  const signal = limit(ALERT_TIMEOUT_MS);
  return fetch(
    url,
    init.body === undefined
      ? { method, signal }
      : { method, body: init.body, signal, ...(init.headers ? { headers: init.headers } : {}) },
  );
}

/**
 * The one AI call the desk makes: a second opinion ("the case against") before an alert goes out.
 * POST to the Messages endpoint only. It can read text and write text; it cannot reach a broker.
 */
export const AI_HOST = "api.anthropic.com";
export const AI_PATH = "/v1/messages";

/** Throws unless the request is a POST to the Messages endpoint. */
export function checkAiRequest(url: string, method = "GET"): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.host !== AI_HOST || parsed.pathname !== AI_PATH) {
    throw new GuardError(
      `paper-only guard: ${parsed.host}${parsed.pathname} is not the AI call the desk may make`,
    );
  }
  if (method.toUpperCase() !== "POST") throw new GuardError(`paper-only guard: ${method} ${AI_PATH} refused`);
  return parsed;
}

/** `fetch` for the AI client: the Messages endpoint only. Passed to the SDK so every call is checked. */
export const aiFetch: typeof fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  checkAiRequest(url, method);
  return fetch(input, init);
};

/**
 * The research scout's reads: GitHub's repository search and arXiv's paper search. GET only, and only
 * these two paths: the scout lists ideas for a person to read, it changes nothing anywhere.
 */
export const SCOUT_ENDPOINTS: ReadonlyMap<string, string> = new Map([
  ["api.github.com", "/search/repositories"],
  ["export.arxiv.org", "/api/query"],
]);

/** Throws unless the request is a GET to one of the scout's two search endpoints. */
export function checkScoutRequest(url: string, method = "GET"): URL {
  const parsed = new URL(url);
  if (method.toUpperCase() !== "GET")
    throw new GuardError(`paper-only guard: ${method} ${parsed.host} refused`);
  if (parsed.protocol !== "https:" || SCOUT_ENDPOINTS.get(parsed.host) !== parsed.pathname) {
    throw new GuardError(
      `paper-only guard: ${parsed.host}${parsed.pathname} is not a search the scout may read`,
    );
  }
  return parsed;
}

/** `fetch` for the scout: GET, the two search endpoints only. */
export function scoutFetch(url: string, headers: Record<string, string> = {}): Promise<Response> {
  checkScoutRequest(url, "GET");
  return fetch(url, { method: "GET", headers, signal: limit() });
}

/**
 * The moonshot scout's reads: Reddit mention counts from ApeWisdom's free API and FINRA's free
 * short-interest files. GET only, and only under these path prefixes.
 */
export const MOONSHOT_ENDPOINTS: ReadonlyMap<string, string> = new Map([
  ["apewisdom.io", "/api/v1.0/filter/"],
  ["cdn.finra.org", "/equity/otcmarket/biweekly/"],
]);

/** Throws unless the request is a GET under one of the moonshot scout's two path prefixes. */
export function checkMoonshotRequest(url: string, method = "GET"): URL {
  const parsed = new URL(url);
  if (method.toUpperCase() !== "GET")
    throw new GuardError(`paper-only guard: ${method} ${parsed.host} refused`);
  const prefix = MOONSHOT_ENDPOINTS.get(parsed.host);
  if (
    parsed.protocol !== "https:" ||
    !prefix ||
    !parsed.pathname.startsWith(prefix) ||
    parsed.pathname.includes("..")
  ) {
    throw new GuardError(
      `paper-only guard: ${parsed.host}${parsed.pathname} is not a source the moonshot scout may read`,
    );
  }
  return parsed;
}

/**
 * The list of every US-listed stock and ETF: Nasdaq Trader's free symbol directory. One file, GET only.
 * The desk reads it to know which symbols exist; prices still come from the data hosts above.
 */
export const UNIVERSE_ENDPOINTS: ReadonlyMap<string, string> = new Map([
  ["www.nasdaqtrader.com", "/dynamic/SymDir/nasdaqtraded.txt"],
]);

/** Throws unless the request is a GET of the symbol directory. */
export function checkUniverseRequest(url: string, method = "GET"): URL {
  const parsed = new URL(url);
  if (method.toUpperCase() !== "GET")
    throw new GuardError(`paper-only guard: ${method} ${parsed.host} refused`);
  if (parsed.protocol !== "https:" || UNIVERSE_ENDPOINTS.get(parsed.host) !== parsed.pathname) {
    throw new GuardError(`paper-only guard: ${parsed.host}${parsed.pathname} is not the symbol directory`);
  }
  return parsed;
}

/** `fetch` for the symbol directory: GET, that one file only. */
export function universeFetch(url: string): Promise<Response> {
  checkUniverseRequest(url, "GET");
  return fetch(url, { method: "GET", signal: limit() });
}

/** Alpha Vantage's earnings calendar: one read-only query, nothing else on that host. */
export const EARNINGS_HOST = "www.alphavantage.co";

/** The Alpha Vantage lookups the desk may make: the earnings calendar and a company's overview (float, sector). */
export const ALPHA_VANTAGE_FUNCTIONS: ReadonlySet<string> = new Set(["EARNINGS_CALENDAR", "OVERVIEW"]);

/** Throws unless the request is a GET of Alpha Vantage's earnings calendar or a company overview. */
export function checkEarningsRequest(url: string, method = "GET"): URL {
  const parsed = new URL(url);
  if (method.toUpperCase() !== "GET")
    throw new GuardError(`paper-only guard: ${method} ${parsed.host} refused`);
  if (
    parsed.protocol !== "https:" ||
    parsed.host !== EARNINGS_HOST ||
    parsed.pathname !== "/query" ||
    !ALPHA_VANTAGE_FUNCTIONS.has(parsed.searchParams.get("function") ?? "")
  ) {
    throw new GuardError(
      `paper-only guard: ${parsed.host}${parsed.pathname} is not the earnings calendar or a company overview`,
    );
  }
  return parsed;
}

/** `fetch` for Alpha Vantage: GET, the earnings calendar and company overviews only. */
export function earningsFetch(url: string): Promise<Response> {
  checkEarningsRequest(url, "GET");
  return fetch(url, { method: "GET", signal: limit() });
}

/** `fetch` for the moonshot scout: GET, its two sources only. */
export function moonshotFetch(url: string, headers: Record<string, string> = {}): Promise<Response> {
  checkMoonshotRequest(url, "GET");
  return fetch(url, { method: "GET", headers, signal: limit() });
}

/**
 * SEC EDGAR, free public filings (data/sec.ts): the ticker list, a company's filing history and a
 * filing's own document. GET only, on these paths only. The SEC asks every automated reader to say who
 * it is, so each request carries the contact in SEC_CONTACT_EMAIL; without it the desk never calls.
 */
export const SEC_HOSTS = ["www.sec.gov", "data.sec.gov"] as const;

/** Throws unless the request is a GET for the ticker list, a filing history or a filed document. */
export function checkSecRequest(url: string, method = "GET"): URL {
  const parsed = new URL(url);
  if (method.toUpperCase() !== "GET")
    throw new GuardError(`paper-only guard: ${method} ${parsed.host} refused`);
  const ok =
    parsed.protocol === "https:" &&
    ((parsed.host === "www.sec.gov" &&
      (parsed.pathname === "/files/company_tickers.json" ||
        /^\/Archives\/edgar\/data\/\d+\/\d+\/[\w.-]+$/.test(parsed.pathname))) ||
      (parsed.host === "data.sec.gov" && /^\/submissions\/CIK\d{10}\.json$/.test(parsed.pathname)));
  if (!ok)
    throw new GuardError(
      `paper-only guard: ${parsed.host}${parsed.pathname} is not an SEC filing the desk may read`,
    );
  return parsed;
}

/** `fetch` for SEC filings: GET, the paths above only, with the contact the SEC asks for. */
export function secFetch(url: string, contact: string): Promise<Response> {
  checkSecRequest(url, "GET");
  return fetch(url, {
    method: "GET",
    headers: { "User-Agent": `TradingAgents paper desk ${contact}`, Accept: "application/json, text/html" },
    signal: limit(),
  });
}
