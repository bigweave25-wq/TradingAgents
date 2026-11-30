// The paper-only guard. The desk sends alerts and never trades: every network request it makes goes
// through `dataFetch`, which allows only GET requests to market data hosts. No broker trading host is
// on the list, and test/guard.test.ts fails the build if order code appears anywhere in the desk.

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

/** `fetch` for the desk: GET only, data hosts only. */
export function dataFetch(url: string, headers: Record<string, string> = {}): Promise<Response> {
  checkRequest(url, "GET");
  return fetch(url, { method: "GET", headers });
}
