// The desk's phone app: reads app.json (built by `npm run desk -- dashboard`) and shows it in five
// screens. Read-only and paper only: it holds no keys, sends nothing anywhere and cannot trade.

const $ = (s) => document.querySelector(s);
const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
const usd = (x) => `$${Number(x).toFixed(2)}`;
const pct = (x) => `${x >= 0 ? "+" : ""}${Number(x).toFixed(1)}%`;
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(`desk.${k}`);
      return v === null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`desk.${k}`, JSON.stringify(v));
    } catch {}
  },
};

// Plain words for every term the app uses; tap a dotted word to read one.
const GLOSSARY = {
  paper: [
    "Paper trade",
    "A pretend trade with pretend money, tracked as if it were real. Nothing is bought or sold.",
  ],
  entry: ["Buy price", "The price range to buy in. If the stock never trades there, the idea is skipped."],
  target: ["Sell price (target)", "Where the plan takes the profit."],
  stop: [
    "Get-out price (stop)",
    "Where the plan takes a small loss if the trade goes wrong, so one bad trade can't do real damage.",
  ],
  short: ["Short", "A bet the price will fall: sell first, buy back lower."],
  score: [
    "Score",
    "0 to 10, to two places: seven checks (setup, the strategy's record, the market trend, volume, reward vs risk, the desk's agreement, the agent's record), weighted by how well each has picked winners. Higher is stronger, not certain. After the trade a second score grades how it went.",
  ],
  spy: [
    "SPY",
    "A fund that tracks the 500 biggest US companies. Beating it is the bar: otherwise you could just own it.",
  ],
  R: [
    "R",
    "The amount risked on one trade. +2R means it made twice what it risked; -1R means it lost exactly what it risked.",
  ],
  gate: [
    "Money gate",
    "The desk must finish 50 graded paper trades and beat SPY before real money is even discussed.",
  ],
  timestop: [
    "Time stop",
    "Day trades close by the cutoff whatever happens, so nothing is held overnight by accident.",
  ],
  cutoff: ["Cutoff", "After this time no new ideas are sent for the day."],
};
const term = (key, label) =>
  `<button type="button" class="term" data-term="${key}">${esc(label ?? GLOSSARY[key][0])}</button>`;

// Wording level: Simple (default), Standard or Expert.
const level = () => store.get("level", "simple");
function levelsText(i) {
  const long = i.side === "long";
  const buy = i.buyLow === i.buyHigh ? usd(i.buyLow) : `${usd(i.buyLow)}–${usd(i.buyHigh)}`;
  if (level() === "simple")
    return long
      ? `${term("entry", "Buy near")} ${buy}, ${term("target", "sell at")} ${usd(i.target)}, ${term("stop", "get out at")} ${usd(i.stop)}`
      : `${term("short", "Sell short")} near ${buy}, ${term("target", "buy back at")} ${usd(i.target)}, ${term("stop", "get out at")} ${usd(i.stop)}`;
  const base = `${term("entry", "Entry")} ${buy} · ${term("target", "Target")} ${usd(i.target)} · ${term("stop", "Stop")} ${usd(i.stop)}`;
  if (level() === "standard") return base;
  const far = long ? i.buyHigh : i.buyLow;
  const risk = Math.abs(far - i.stop) || 1;
  return `${base} · T2 ${usd(i.target2)} · ${(Math.abs(i.target - far) / risk).toFixed(1)}${term("R", "R")} to T1`;
}
const sideWord = (i) => (i.side === "long" ? "Buy" : "Short");

let feed = null;

async function load() {
  try {
    const res = await fetch("app.json", { cache: "no-store" });
    if (!res.ok) throw new Error(String(res.status));
    feed = await res.json();
    store.set("feed", feed);
  } catch {
    feed = store.get("feed", null);
  }
  render();
}

// The cutoff as a moment in time: the session's date and clock time in the desk's time zone.
function cutoffAt(c) {
  const [y, m, d] = c.session.split("-").map(Number);
  const [hh, mm] = c.time.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: c.zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(new Date(guess));
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const asZone = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return new Date(guess - (asZone - guess));
}
function clock(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}
function countdown() {
  const el = $("#count");
  if (!el || !feed) return;
  const left = cutoffAt(feed.cutoff) - Date.now();
  if (left <= 0) {
    el.textContent = "closed for today";
    return;
  }
  const h = Math.floor(left / 3.6e6);
  const m = Math.floor((left % 3.6e6) / 6e4);
  el.textContent =
    h > 24 ? `next session ${feed.cutoff.session}` : `${h}h ${String(m).padStart(2, "0")}m left`;
}
setInterval(countdown, 30000);

// Scores: two places when there are any (9.56), and "rough" until 50 trades are graded.
const fmtScore = (x) =>
  x === null || x === undefined ? "–" : Number.isInteger(x) ? String(x) : Number(x).toFixed(2);
const rough = () => Boolean(feed.journal?.rough);
const signedR = (r) => (r === null || r === undefined ? "–" : `${r >= 0 ? "+" : ""}${Number(r).toFixed(2)}R`);

// The journal: every alerted idea, newest first, searchable and filterable.
const JFILTERS = [
  ["all", "All"],
  ["wins", "Wins"],
  ["losses", "Losses"],
  ["outliers", "Outliers"],
  ["waiting", "Waiting"],
];
function journalRows() {
  const j = feed.journal;
  if (!j) return [];
  const q = (store.get("jq", "") || "").toLowerCase();
  const f = store.get("jf", "all");
  return j.entries.filter((e) => {
    if (q && !`${e.symbol} ${e.agent} ${e.strategy} ${e.date}`.toLowerCase().includes(q)) return false;
    if (f === "wins") return e.r !== null && e.r > 0;
    if (f === "losses") return e.r !== null && e.r <= 0;
    if (f === "outliers") return e.outlier !== null;
    if (f === "waiting") return e.status === "Waiting";
    return true;
  });
}
function journalList() {
  const rows = journalRows();
  if (!rows.length) return `<p class="muted">Nothing matches.</p>`;
  return rows
    .slice(0, 200)
    .map(
      (
        e,
      ) => `<details class="card jentry"><summary><span><span class="side-${e.side}">${e.side === "long" ? "Buy" : "Short"}</span> <b>${esc(e.symbol)}</b> <span class="muted">${esc(e.date)}</span></span>
<span class="jnums">${e.r === null ? `${fmtScore(e.pre)} · ${e.status === "Waiting" ? "waiting" : esc(e.status.toLowerCase())}` : `${fmtScore(e.pre)} → ${fmtScore(e.post)} · ${signedR(e.r)}`}${e.outlier ? ` <span class="flag flag-${e.outlier}">${e.outlier === "missed" ? "missed" : "beat"}</span>` : ""}</span></summary>
<div>${esc(e.status)} · ${esc(e.agent)} · ${esc(e.strategy)}</div>
${e.mfeR !== null && e.maeR !== null ? `<div class="muted">Best ${signedR(e.mfeR)}, worst ${signedR(e.maeR)}</div>` : ""}
<div>${esc(e.lesson)}</div>
${e.outlier ? `<a href="#review/${encodeURIComponent(e.id)}">Read the full review →</a>` : ""}</details>`,
    )
    .join("");
}
function journal() {
  if (!feed.journal) return `<p class="muted">The journal appears after the desk's next run.</p>`;
  const f = store.get("jf", "all");
  return `<div class="card"><label class="muted" for="jq">Search symbol, agent, strategy or date</label>
<input id="jq" type="search" value="${esc(store.get("jq", ""))}" placeholder="e.g. NVDA or rico" autocomplete="off">
<div class="seg jseg" role="group" aria-label="Filter">${JFILTERS.map(([k, label]) => `<button type="button" data-jf="${k}" aria-pressed="${f === k}">${label}</button>`).join("")}</div>
<div class="muted">Score before → after, then the result. ${rough() ? "Scores are rough until 50 graded trades." : ""}</div></div>
<div id="jlist">${journalList()}</div>`;
}

// One outlier's full review: why it missed, or why it worked.
function reviewView(id) {
  const r = (feed.journal?.reviews ?? []).find((x) => x.proposalId === id);
  if (!r) return `<p class="muted">No review for that trade.</p><a href="#journal">Back to the journal</a>`;
  const list = (title, items) =>
    items.length
      ? `<div class="card"><h3>${title}</h3><ul>${items.map((x) => `<li>${esc(x)}</li>`).join("")}</ul></div>`
      : "";
  return `<a class="back" href="#journal">← Journal</a>
<div class="card review-${r.kind}"><h3>${esc(r.title)}</h3>
<div>Score <b>${fmtScore(r.pre)}</b> before, <b>${fmtScore(r.post)}</b> after · ${signedR(r.r)} on paper${
    r.expectedR !== null ? ` · its score band averages ${signedR(r.expectedR)}` : ""
  }</div><div class="muted">${esc(r.date)}</div></div>
${list("What happened", r.path)}
${r.market ? `<div class="card"><h3>The market</h3><div>${esc(r.market)}</div></div>` : ""}
${list("News and filings", r.news)}
${list(r.kind === "missed" ? "Checks that called it wrong" : "Checks that held it back", r.wrong)}
${list(r.kind === "missed" ? "Checks that warned" : "Checks that called it right", r.right)}
${list("Desk members", r.agents)}
<div class="card"><h3>For the lab</h3><div><b>${esc(r.suggestion.rule)}</b></div><div class="muted">${esc(r.suggestion.why)}</div>
<div class="muted">Not applied: the lab tests it on past data first, and any change comes as a pull request to approve.</div></div>`;
}

// How well the score predicts: the share of wins in each score band. A good score climbs to the right.
function calibrationCard() {
  const bands = feed.journal?.calibration ?? [];
  const total = bands.reduce((a, b) => a + b.trades, 0);
  if (!total) return "";
  const W = 320;
  const H = 150;
  const bw = W / bands.length;
  const bars = bands
    .map((b, k) => {
      const h = b.winRate === null ? 0 : b.winRate * (H - 40);
      const x = k * bw + 8;
      return `<rect x="${x}" y="${H - 22 - h}" width="${bw - 16}" height="${h}" rx="4" class="cal"/>
<text x="${x + (bw - 16) / 2}" y="${H - 26 - h}" text-anchor="middle">${b.winRate === null ? "" : `${Math.round(b.winRate * 100)}%`}</text>
<text x="${x + (bw - 16) / 2}" y="${H - 8}" text-anchor="middle">${esc(b.label)}</text>`;
    })
    .join("");
  return `<div class="card"><h3>Does the score work?</h3>
<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Share of trades that won in each score band">${bars}</svg>
<div class="muted">Share that won, by score band (${total} graded). ${bands.map((b) => `${b.label}: ${b.trades}`).join(" · ")}${
    feed.journal.weightsFittedOn ? ` · weights refitted ${esc(feed.journal.weightsFittedOn)}` : ""
  }</div></div>`;
}

function statsTable(title, rows) {
  if (!rows.length) return "";
  const lvl = level();
  const arrow = (t) => (t === null ? "" : t > 0.05 ? " ↑" : t < -0.05 ? " ↓" : " →");
  const head =
    lvl === "simple"
      ? "<tr><th></th><th>Trades</th><th>Wins</th><th>Average</th></tr>"
      : "<tr><th></th><th>Trades</th><th>Wins</th><th>Mean</th><th>Median</th><th>Expect.</th><th>Best</th><th>Worst</th></tr>";
  const body = rows
    .map((s) =>
      lvl === "simple"
        ? `<tr><td>${esc(s.name)}</td><td>${s.trades}</td><td>${Math.round((s.winRate ?? 0) * 100)}%</td><td>${signedR(s.meanR)}${arrow(s.trend)}</td></tr>`
        : `<tr><td>${esc(s.name)}</td><td>${s.trades}</td><td>${Math.round((s.winRate ?? 0) * 100)}%</td><td>${signedR(s.meanR)}${arrow(s.trend)}</td><td>${signedR(s.medianR)}</td><td>${signedR(s.expectancy)}</td><td>${signedR(s.best)}</td><td>${signedR(s.worst)}</td></tr>`,
    )
    .join("");
  return `<div class="card"><h3>${title}</h3><div class="scroll"><table class="stats">${head}${body}</table></div>
<div class="muted">Arrows: the last 10 trades against the 10 before.</div></div>`;
}

function lessonsCard() {
  const l = feed.journal?.lessons ?? [];
  if (!l.length) return "";
  return `<div class="card"><h3>Lessons learned</h3><ul>${l
    .slice(0, 10)
    .map(
      (x) =>
        `<li><b>${esc(x.symbol)}</b> ${x.kind === "missed" ? "missed" : "beat its score"} (${esc(x.date)}): ${esc(x.rule)} <span class="muted">· waiting for a lab test</span></li>`,
    )
    .join("")}</ul></div>`;
}

function deskCheck() {
  const p = feed.health?.problems ?? [];
  return `<div class="card"><h3>Desk check</h3>${
    p.length
      ? `<ul>${p.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`
      : `<div>All scheduled runs fired. No problems found.</div>`
  }<div class="muted">From Helm, the Captain, after each run. Next run due by ${esc(
    feed.health
      ? new Date(feed.health.nextUpdateBy).toLocaleString([], {
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        })
      : "–",
  )}.</div></div>`;
}

function weightsCard() {
  const j = feed.journal;
  if (!j?.weights?.length) return "";
  return `<div class="card"><h3>How the score is built</h3><table class="stats">${j.weights
    .map((w) => `<tr><td>${esc(w.name)}</td><td>${Math.round(w.weight * 100)}%</td></tr>`)
    .join("")}</table><div class="muted">${
    j.weightsFittedOn
      ? `Refitted ${esc(j.weightsFittedOn)} from graded trades, once a month.`
      : "Starting weights; they refit monthly once 60 filled trades are graded."
  }</div></div>`;
}

function runLog() {
  const runs = feed.journal?.runs ?? [];
  if (!runs.length) return "";
  return `<div class="card"><h3>Run log</h3><table class="stats">${runs
    .map(
      (r) =>
        `<tr><td>${esc(new Date(r.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</td><td>${esc(r.kind)}</td><td class="muted">${r.minutes === null ? "running or stopped" : `${r.minutes} min`}</td></tr>`,
    )
    .join("")}</table></div>`;
}

function ideaCard(i) {
  const top = i.top
    ? `<div class="toppick">★ Top pick today</div><div class="muted">Highest score this morning, for a same-day hold. Unproven until its picks are graded.</div>`
    : "";
  return `<a class="card${i.top ? " top" : ""}" href="#idea/${encodeURIComponent(i.id)}">
${top}<h3><span><span class="side-${i.side}">${sideWord(i)}</span> ${esc(i.symbol)}</span><span class="score" aria-label="Score ${fmtScore(i.score)} of 10">${fmtScore(i.score)}/10</span></h3>
<div class="levels">${levelsText(i)}</div>
<div class="muted">${esc(i.reason)}</div>
<div class="status st-${i.status.replace(/ /g, "-")}">${esc(i.status)}${i.r !== null && level() !== "simple" ? ` · ${i.r >= 0 ? "+" : ""}${i.r}R` : ""}</div>
</a>`;
}

function askCard() {
  const w = feed.watch ?? { moveBy: 1.5, maxPerDay: 2, max: 20 };
  return `<div class="card"><h3>Ask about a stock</h3>
<p class="muted">Send <b>/ask TSLA</b> to your desk bot in Telegram for a score out of 10, why, and whether there's a setup now. <b>/watch TSLA</b> adds it to your watch list (up to ${w.max}): when its score moves ${w.moveBy} points the bot messages you, at most ${w.maxPerDay} a day and inside the daily alert limit. Answers come on the desk's next run.</p>
<p class="muted">Your answers and watch list stay in Telegram: this app's data is public, so it never lists them.</p>
<label class="muted" for="ticker">Stock</label>
<div class="row"><input id="ticker" autocomplete="off" autocapitalize="characters" maxlength="10" placeholder="TSLA" /><button type="button" data-cmd="ask">Copy /ask</button><button type="button" class="ghost" data-cmd="watch">Copy /watch</button></div>
<div class="muted copied" id="cmd-note"></div>
<p class="muted">The app can't message the bot itself: paste the copied command into your chat with the desk bot.</p></div>`;
}

function today() {
  const waiting = feed.today.filter((i) => i.status === "Waiting" && !callOf(i));
  const decided = feed.today.filter((i) => calls()[i.id]);
  const needs = waiting.length
    ? `<div class="card needs"><h3>Needs you</h3>
${waiting
  .map(
    (
      i,
    ) => `<div class="need"><div>Decide on ${i.top ? "★ " : ""}<b>${esc(i.symbol)}</b>${i.top ? " (top pick)" : ""} before the ${term("cutoff", "cutoff")} at ${clock(feed.cutoff.time)} ${esc(feed.cutoff.label)}</div>
<div class="muted trade">${esc(tradeSentence(i))}</div>
<div class="row"><button type="button" data-copy-trade="${esc(i.id)}" data-where="need">Copy trade</button><button type="button" class="ghost" data-call="took" data-id="${esc(i.id)}">I took it</button><button type="button" class="ghost" data-call="skipped" data-id="${esc(i.id)}">I skipped it</button></div>
<div class="muted copied" data-copied="need-${esc(i.id)}"></div></div>`,
  )
  .join("")}
<div class="muted">Cutoff: <span id="count" class="count"></span></div></div>`
    : `<div class="card"><h3>Nothing needs you</h3><div class="muted">${
        decided.length
          ? decided.map((i) => `${esc(i.symbol)}: ${callLine(calls()[i.id])}`).join(" · ")
          : "No open ideas waiting on a decision."
      }</div></div>`;
  const market = feed.market ? `<p class="muted">Market: ${esc(feed.market)}</p>` : "";
  const ideas = feed.today.length
    ? feed.today.map(ideaCard).join("")
    : `<p class="muted">No ideas today. The desk only sends one when a setup meets every rule.</p>`;
  return `${needs}${market}<h2>Today's ideas</h2>${ideas}${askCard()}${
    feed.recent.length ? `<h2>Earlier</h2>${feed.recent.slice(0, 8).map(ideaCard).join("")}` : ""
  }`;
}

function chartSvg(i) {
  const bars = i.bars;
  if (!bars.length) return `<p class="muted">No chart yet.</p>`;
  const W = 340,
    H = 190,
    L = 4,
    R = 66,
    T = 8,
    B = 16;
  const prices = [...bars.flatMap((b) => [b[2], b[3]]), i.buyLow, i.buyHigh, i.stop, i.target];
  let lo = Math.min(...prices),
    hi = Math.max(...prices);
  const pad = (hi - lo) * 0.06 || 1;
  lo -= pad;
  hi += pad;
  const y = (p) => T + (1 - (p - lo) / (hi - lo)) * (H - T - B);
  const step = (W - L - R) / bars.length;
  const candles = bars.map((b, k) => {
    const x = L + k * step + step / 2;
    const up = b[4] >= b[1];
    const top = y(Math.max(b[1], b[4])),
      bot = y(Math.min(b[1], b[4]));
    return `<g class="${up ? "up" : "dn"}"><line x1="${x}" x2="${x}" y1="${y(b[2])}" y2="${y(b[3])}"/><rect x="${x - step * 0.3}" y="${top}" width="${step * 0.6}" height="${Math.max(1, bot - top)}"/></g>`;
  });
  const lineAt = (p, cls, label) =>
    `<line class="${cls}" x1="${L}" x2="${W - R}" y1="${y(p)}" y2="${y(p)}"/><text x="${W - R + 4}" y="${y(p) + 4}">${label} ${p.toFixed(2)}</text>`;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(i.symbol)} recent prices with the buy range, sell price and get-out price">
<rect class="entry" x="${L}" width="${W - L - R}" y="${y(i.buyHigh)}" height="${Math.max(2, y(i.buyLow) - y(i.buyHigh))}"/>
${candles.join("")}${lineAt(i.target, "tgt", "Sell")}${lineAt(i.stop, "stp", "Out")}
<text x="${L}" y="${H - 3}">${esc(bars[0][0])}</text><text x="${W - R}" y="${H - 3}" text-anchor="end">${esc(bars.at(-1)[0])}</text></svg>`;
}

function ticketText(i) {
  const long = i.side === "long";
  return [
    `${long ? "BUY" : "SELL SHORT"} ${i.symbol} (paper)`,
    `Limit ${usd(long ? i.buyHigh : i.buyLow)} (range ${usd(i.buyLow)}-${usd(i.buyHigh)})`,
    `Take profit ${usd(i.target)}`,
    `Stop loss ${usd(i.stop)}`,
    `Session ${i.session}, out by the cutoff`,
  ].join("\n");
}

// One plain sentence to paste into a broker's own assistant, e.g.
// "Sell short NVDA near $122.00-$137.00, buy back at $100.00, stop out at $133.00".
function tradeSentence(i) {
  const range = `${usd(i.buyLow)}-${usd(i.buyHigh)}`;
  return i.side === "long"
    ? `Buy ${i.symbol} near ${range}, sell at ${usd(i.target)}, stop out at ${usd(i.stop)}`
    : `Sell short ${i.symbol} near ${range}, buy back at ${usd(i.target)}, stop out at ${usd(i.stop)}`;
}

// Your own calls on each idea: took it or skipped it, and when. Kept on this phone only (the app
// sends nothing anywhere), so nothing about your real trades reaches the public site.
const calls = () => store.get("calls", {});
const callOf = (i) => {
  const c = calls()[i.id];
  if (c) return c;
  // No answer: the idea's cutoff passed without a tap.
  const past =
    i.session < feed.cutoff.session ||
    (i.session === feed.cutoff.session && Date.now() > cutoffAt(feed.cutoff));
  return past ? { choice: "none" } : null;
};
const CALL_WORDS = { took: "You took it", skipped: "You skipped it", none: "No answer" };
const timeOf = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const callLine = (c) => (c ? `${CALL_WORDS[c.choice]}${c.at ? ` at ${timeOf(c.at)}` : ""}` : "");

function detail(id) {
  const i = [...feed.today, ...feed.recent].find((x) => x.id === id);
  if (!i) return `<p class="muted">That idea is no longer on the list.</p><a href="#today">Back to Today</a>`;
  return `<a class="back" href="#today">← Today</a>
<div class="card"><h3><span><span class="side-${i.side}">${sideWord(i)}</span> ${esc(i.symbol)}</span><span class="score">${fmtScore(i.score)}/10</span></h3>
<div class="muted">Score ${fmtScore(i.score)}${rough() ? " (rough until 50 graded trades)" : ""}${i.post !== null ? ` before · ${fmtScore(i.post)} after` : ""}${
    i.outlier
      ? ` · <a href="#review/${encodeURIComponent(i.id)}">why it ${i.outlier === "missed" ? "missed" : "worked"} →</a>`
      : ""
  }</div>
<div class="levels">${levelsText(i)}</div>${chartSvg(i)}
<div class="status st-${i.status.replace(/ /g, "-")}">Status: ${esc(i.status)}</div></div>
<div class="card"><h3>Case for</h3><div>${esc(i.reason)}</div></div>
<div class="card"><h3>Case against</h3><div>${i.against ? esc(i.against) : "No objection was raised on this one."}</div></div>
<div class="card"><h3>Copy the trade</h3><div class="trade">${esc(tradeSentence(i))}</div>
<div class="row"><button type="button" data-copy-trade="${esc(i.id)}" data-where="detail">Copy trade</button><button type="button" class="ghost" id="copy" data-id="${esc(i.id)}">Copy ticket numbers</button></div>
<div class="muted copied" data-copied="detail-${esc(i.id)}"></div><div id="copied" class="muted"></div></div>
${yourCall(i)}
<p class="muted">The copy is for pasting into your own broker app yourself. This app never places an order. ${term("paper")}.</p>`;
}

function yourCall(i) {
  const c = callOf(i);
  if (c)
    return `<div class="card"><h3>Your call</h3><div>${callLine(c)}</div>${
      calls()[i.id]
        ? `<div class="row"><button type="button" class="ghost" data-call="undo" data-id="${esc(i.id)}">Undo</button></div>`
        : ""
    }</div>`;
  return `<div class="card"><h3>Your call</h3><div class="row"><button type="button" class="ghost" data-call="took" data-id="${esc(i.id)}">I took it</button><button type="button" class="ghost" data-call="skipped" data-id="${esc(i.id)}">I skipped it</button></div>
<div class="muted">Saved on this phone only.</div></div>`;
}

function spark(points) {
  if (points.length < 2) return "";
  const lo = Math.min(0, ...points),
    hi = Math.max(0, ...points);
  const y = (v) => 26 - ((v - lo) / (hi - lo || 1)) * 24;
  return `<svg class="spark" viewBox="0 0 100 28" aria-hidden="true"><path d="${points.map((v, k) => `${k ? "L" : "M"}${((k / (points.length - 1)) * 100).toFixed(1)},${y(v).toFixed(1)}`).join("")}"/></svg>`;
}

function doing() {
  const agents = feed.agents.length
    ? feed.agents
        .map(
          (
            a,
          ) => `<div class="card"><div class="row"><div class="avatar" aria-hidden="true">${esc(a.name[0].toUpperCase())}</div>
<div style="flex:1"><h3 style="margin:0">${esc(a.name[0].toUpperCase() + a.name.slice(1))}</h3><div class="muted">${esc(a.about)}</div></div>${spark(a.trend)}</div>
<div>${a.graded} graded · ${a.winRate === null ? "no wins yet" : `wins ${Math.round(a.winRate * 100)}%`} · ${a.avgR === null ? "" : `average ${a.avgR >= 0 ? "+" : ""}${a.avgR}${term("R", "R")}`}</div></div>`,
        )
        .join("")
    : `<p class="muted">No graded trades yet.</p>`;
  const top = feed.strategies.slice(0, 3);
  const rest = feed.strategies.slice(3);
  const strat = (s) =>
    `<div class="card"><div class="row"><h3 style="flex:1;margin:0">${esc(s.name)}</h3>${spark(s.trend ?? [])}</div>
<div class="stats3"><div><b>${s.graded}</b><span>graded</span></div><div><b>${s.winRate == null ? "–" : `${Math.round(s.winRate * 100)}%`}</b><span>won</span></div><div><b>${s.avgR === null ? "–" : `${s.avgR >= 0 ? "+" : ""}${s.avgR}R`}</b><span>average</span></div></div>
<div class="muted">${s.years ? `Worked in ${s.yearsUp} of ${s.years} year${s.years === 1 ? "" : "s"} it traded` : "Not graded yet"}</div></div>`;
  const lesson = feed.lesson
    ? `<div class="card"><h3>Today's lesson</h3><div>${esc(feed.lesson)}</div></div>`
    : "";
  const j = feed.journal;
  const deeper = j
    ? `<a class="card linkcard" href="#journal"><h3>Journal →</h3><div class="muted">Every idea with its score before and after, searchable.</div></a>${calibrationCard()}${lessonsCard()}${statsTable("By strategy", j.stats.strategies)}${statsTable("By desk member", j.stats.agents)}`
    : "";
  // The market mood: today's, and where each champion and desk member does best and worst (15+ trades a mood).
  const m = feed.moods;
  const moods = m
    ? `<h2>Market mood</h2><div class="card"><h3>Today: ${esc(m.today ?? "unknown")}</h3>${
        m.lines.length
          ? m.lines.map((l) => `<div class="muted">${esc(l)}</div>`).join("")
          : `<div class="muted">No graded trades by mood yet.</div>`
      }</div>`
    : "";
  return `${lesson}${deeper}<h2>The desk</h2>${agents}<h2>Strategies</h2>${top.map(strat).join("") || `<p class="muted">None graded yet.</p>`}${
    rest.length ? `<details><summary>${rest.length} more</summary>${rest.map(strat).join("")}</details>` : ""
  }${moods}${scoreboardCard()}`;
}

// The strategy scoreboard (report/scoreboard.ts): how much evidence each strategy has, ranked in shadow.
// Aggregates only; no money is moved by this score.
function scoreboardCard() {
  const b = feed.scoreboard;
  if (!b) return "";
  const t = b.tiers;
  const rows = b.top.length
    ? b.top
        .map(
          (r) =>
            `<div class="row"><div style="flex:1"><b>${esc(r.name)}</b><div class="muted">${esc(r.assetClass)} · ${esc(r.confidence)}</div></div><div style="text-align:right"><div>${esc(r.tier)}</div><div class="muted">score ${esc(String(Math.round(r.score)))} · ${esc(String(r.n))} trades</div></div></div>`,
        )
        .join("")
    : `<div class="muted">No strategy has enough graded trades to score yet.</div>`;
  const losers = b.losers.length
    ? `<div class="muted">Clear losers on file: ${b.losers.map(esc).join(", ")}.</div>`
    : "";
  const next = b.nextStepDate
    ? `<div class="muted">A tier can next move up on ${esc(b.nextStepDate)}.</div>`
    : "";
  return `<h2>Strategy scoreboard</h2><div class="card"><h3>${esc(b.headline)}</h3>
<div class="muted">${t.championCandidate} champion-candidate · ${t.promising} promising · ${t.unproven} unproven · ${t.reject} reject${b.strategiesTooFew ? ` · ${b.strategiesTooFew} too few trades` : ""}</div>
${rows}${losers}${next}
<div class="muted">Ranked in shadow; no money is moved by this score.</div></div>`;
}

// The paper account against holding SPY over the same days, as two lines in percent.
function equityChart(curve) {
  if (!curve || curve.length < 2) return "";
  const W = 340,
    H = 170,
    L = 34,
    R = 8,
    T = 10,
    B = 18;
  const vals = curve.flatMap((p) => [p[1], p[2]]).filter((v) => v !== null);
  let lo = Math.min(0, ...vals),
    hi = Math.max(0, ...vals);
  const pad = (hi - lo) * 0.08 || 1;
  lo -= pad;
  hi += pad;
  const x = (k) => L + (k / (curve.length - 1)) * (W - L - R);
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const path = (idx) => {
    let d = "";
    let pen = false;
    curve.forEach((p, k) => {
      if (p[idx] === null) {
        pen = false;
        return;
      }
      d += `${pen ? "L" : "M"}${x(k).toFixed(1)},${y(p[idx]).toFixed(1)}`;
      pen = true;
    });
    return d;
  };
  const last = curve.at(-1);
  return `<svg class="chart eq" viewBox="0 0 ${W} ${H}" role="img" aria-label="Paper account ${last[1]}% against SPY ${last[2] ?? "unknown"}% since the first trade">
<line class="zero" x1="${L}" x2="${W - R}" y1="${y(0)}" y2="${y(0)}"/><text x="${L - 4}" y="${y(0) + 4}" text-anchor="end">0%</text>
${y(0) - T > 16 ? `<text x="${L - 4}" y="${T + 8}" text-anchor="end">${hi.toFixed(1)}</text>` : ""}${H - B - y(0) > 16 ? `<text x="${L - 4}" y="${H - B}" text-anchor="end">${lo.toFixed(1)}</text>` : ""}
<path class="spyline" d="${path(2)}"/><path class="deskline" d="${path(1)}"/>
<text x="${L}" y="${H - 3}">${esc(curve[0][0])}</text><text x="${W - R}" y="${H - 3}" text-anchor="end">${esc(last[0])}</text></svg>
<div class="legend"><span class="k desk"></span>Paper account ${pct(last[1])} <span class="k spy"></span>SPY ${last[2] === null ? "–" : pct(last[2])}</div>`;
}

function score() {
  const s = feed.score;
  const done = Math.min(s.gate.done, s.gate.target);
  const share = Math.round((done / s.gate.target) * 100);
  const milestones = [10, 25, 50].filter((m) => done >= m);
  const seen = store.get("milestones", []);
  const fresh = milestones.filter((m) => !seen.includes(m));
  if (fresh.length) store.set("milestones", milestones);
  const party = fresh.length
    ? `<div class="card celebrate">🎉 ${fresh.at(-1)} graded trades! ${fresh.at(-1) === 50 ? "The test run is complete." : "Keep going."}</div>`
    : "";
  const vs =
    s.deskPct !== null && s.spyPct !== null
      ? `<div class="card"><h3>Against ${term("spy", "SPY")}</h3><div>The paper account is ${pct(s.deskPct)}; SPY is ${pct(s.spyPct)} over the same days. ${
          s.deskPct > s.spyPct
            ? "Ahead of the market so far."
            : "Behind the market so far: owning SPY would have done better."
        }</div>${equityChart(s.curve)}</div>`
      : "";
  const statsCard = s.showStats
    ? `<div class="card"><h3>Record</h3><div>${s.graded} graded · wins ${Math.round(s.winRate * 100)}% · average ${s.avgR >= 0 ? "+" : ""}${s.avgR}${term("R", "R")}</div></div>`
    : `<p class="muted">Win rate and averages appear after 10 graded trades (${s.graded} so far), so a lucky start doesn't look like a record.</p>`;
  return `${party}<div class="card"><h3>Road to 50 graded trades</h3><div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="${s.gate.target}" aria-valuenow="${done}"><span style="width:${share}%"></span></div>
<div class="muted">${done} of ${s.gate.target} · the ${term("gate", "money gate")} needs all ${s.gate.target} and a win over SPY</div></div>${vs}${statsCard}${monthCardView(feed.monthCard)}${callsCard()}`;
}

// Last month's report card: code-only ideas, AI-debated ideas and top picks, against SPY.
function monthCardView(c) {
  if (!c || !Array.isArray(c.rows)) return "";
  const r = (x) => (x === null || x === undefined ? "–" : `${x >= 0 ? "+" : ""}${Number(x).toFixed(2)}R`);
  const rows = c.rows
    .map(
      (x) =>
        `<div class="row"><span>${esc(x.label)}</span><span>${x.trades ? `${x.trades} trades · ${x.winRate}% won · avg ${r(x.avgR)} · total ${r(x.totalR)}` : "no filled trades"}</span></div>`,
    )
    .join("");
  const spy =
    c.spyPct === null || c.spyPct === undefined ? "no prices" : `${c.spyPct >= 0 ? "+" : ""}${c.spyPct}%`;
  return `<div class="card monthcard"><h3>Report card, ${esc(c.month)}</h3>${rows}<div class="row"><span>SPY</span><span>${spy} for the month</span></div></div>`;
}

// Took vs skipped: how many of each, and how the paper version of each group did once graded.
function callsCard() {
  const groups = { took: [], skipped: [], none: [] };
  for (const i of [...feed.today, ...feed.recent]) {
    const c = callOf(i);
    if (c) groups[c.choice].push(i);
  }
  if (!groups.took.length && !groups.skipped.length) return "";
  const line = (k) => {
    const g = groups[k];
    const graded = g.filter((i) => i.r !== null);
    const avg = graded.length ? graded.reduce((a, i) => a + i.r, 0) / graded.length : null;
    const avgText =
      avg === null
        ? ""
        : ` · paper average ${avg >= 0 ? "+" : ""}${avg.toFixed(2)}R over ${graded.length} graded`;
    return `<div>${CALL_WORDS[k]}: <b>${g.length}</b>${avgText}</div>`;
  };
  return `<div class="card"><h3>Your calls</h3>${line("took")}${line("skipped")}${line("none")}
<div class="muted">From your taps on this phone. Compare the groups to see whether your own picks beat the desk's.</div></div>`;
}

function advanced() {
  return `<div class="card"><h3>More detail</h3>
<p><a href="../index.html">Full journal</a>: every idea, moonshots, crypto and futures panels, and the job log.</p>
<p><a href="../league.html">Strategy league</a>: the lab, research scout and changelog.</p>
<p><a href="../lessons.html">Lessons learned</a>.</p>
<p><a href="#journal">Journal</a>: every alerted idea, its score before and after, and the outlier reviews.</p></div>
${deskCheck()}${weightsCard()}${runLog()}
<div class="card"><h3>Words used</h3><dl>${Object.values(GLOSSARY)
    .map(([t, d]) => `<dt>${esc(t)}</dt><dd>${esc(d)}</dd>`)
    .join("")}</dl></div>`;
}

function settings() {
  const seg = (name, value, options) =>
    `<div class="seg" role="group" aria-label="${esc(name)}">${options
      .map(
        ([v, label]) =>
          `<button type="button" data-set="${esc(name)}" data-value="${v}" aria-pressed="${v === value}">${label}</button>`,
      )
      .join("")}</div>`;
  return `<div class="card"><h3>Wording</h3>${seg("level", level(), [
    ["simple", "Simple"],
    ["standard", "Standard"],
    ["expert", "Expert"],
  ])}
<p class="muted">Simple: plain words. Standard: trading terms. Expert: adds R and second targets.</p></div>
<div class="card"><h3>Theme</h3>${seg("theme", store.get("theme", "dark"), [
    ["dark", "Dark"],
    ["light", "Light"],
  ])}
<p class="muted">Colors are placeholders until your color reference is in.</p></div>
<div class="card"><h3>Alerts</h3><div>At most ${feed ? feed.limits.alertsPerDay : "–"} alerts a day, each risking ${feed ? feed.limits.riskPerTradePct : "–"}% of the paper account.</div>
<div class="muted">Quiet hours: alerts only come during market hours on trading days, and the after-close swing alert. Limits are set in the desk's config, not here.</div></div>
<div class="card"><button type="button" id="tour-again" class="ghost">Show the tour again</button></div>`;
}

const TITLES = {
  today: "Today",
  idea: "Idea",
  doing: "How it's doing",
  score: "Scorecard",
  advanced: "Advanced",
  settings: "Settings",
  journal: "Journal",
  review: "Review",
};
// The desk can only report problems when it runs. If GitHub stops running it, the app notices on its
// own: the data is older than the Chief said the next run would be.
function healthBanner(now = Date.now()) {
  const h = feed?.health;
  if (!h) return "";
  if (now > Date.parse(h.nextUpdateBy) + 30 * 60_000) {
    const since = new Date(feed.updated_at).toLocaleString([], {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    });
    return `<div class="banner bad"><b>The desk has stopped running.</b> Nothing new since ${esc(since)}. Its scheduled runs may be switched off: on GitHub, open Actions, then Desk alerts, and enable it or tap Run workflow.</div>`;
  }
  if (h.problems.length)
    return `<div class="banner warn"><b>Desk check:</b> ${esc(h.problems[0])}${h.problems.length > 1 ? ` <span class="muted">(+${h.problems.length - 1} more on Advanced)</span>` : ""}</div>`;
  return "";
}

function render() {
  const [tab, arg] = (location.hash.slice(1) || "today").split("/");
  const name = TITLES[tab] ? tab : "today";
  $("#title").textContent = TITLES[name];
  for (const a of document.querySelectorAll(".tabs a"))
    a.toggleAttribute(
      "aria-current",
      a.dataset.tab === name ||
        (name === "idea" && a.dataset.tab === "today") ||
        ((name === "journal" || name === "review") && a.dataset.tab === "doing"),
    );
  for (const a of document.querySelectorAll(".tabs a[aria-current]")) a.setAttribute("aria-current", "page");
  if (!feed && name !== "settings") {
    $("#view").innerHTML = `<p class="muted pad">No data yet. It appears after the desk's next run.</p>`;
    return;
  }
  $("#health").innerHTML = healthBanner();
  $("#updated").textContent = feed
    ? `updated ${new Date(feed.updated_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
    : "";
  const views = {
    today,
    doing,
    score,
    advanced,
    settings,
    idea: () => detail(decodeURIComponent(arg ?? "")),
    journal,
    review: () => reviewView(decodeURIComponent(arg ?? "")),
  };
  const wide = window.matchMedia("(min-width: 760px)").matches;
  if (wide && (name === "today" || name === "idea")) {
    $("#title").textContent = TITLES.today;
    // Unfolded: the list on the left, the chosen idea (or the first) on the right.
    const ideas = [...feed.today, ...feed.recent];
    const id = name === "idea" ? decodeURIComponent(arg ?? "") : ideas[0]?.id;
    $("#view").innerHTML =
      `<div class="split"><div class="pane-list">${today()}</div><div class="pane-detail">${
        id ? detail(id) : `<p class="muted">Pick an idea to see its chart.</p>`
      }</div></div>`;
    const chosen = id
      ? document.querySelector(`.pane-list a.card[href="#idea/${CSS.escape(encodeURIComponent(id))}"]`)
      : null;
    if (chosen) chosen.classList.add("chosen");
  } else if (wide && (name === "doing" || name === "advanced")) {
    $("#view").innerHTML = `<div class="grid2">${views[name]()}</div>`;
  } else $("#view").innerHTML = views[name]();
  countdown();
  if (!(wide && name === "idea")) window.scrollTo(0, 0);
}
window.matchMedia("(min-width: 760px)").addEventListener("change", () => render());

document.addEventListener("click", async (e) => {
  const t = e.target.closest(
    "[data-term], [data-set], [data-jf], [data-copy-trade], [data-call], [data-cmd], #copy, #sheet-close, #tour-again",
  );
  if (!t) return;
  if (t.dataset.cmd) {
    const note = $("#cmd-note");
    const symbol = ($("#ticker")?.value ?? "").trim().toUpperCase().replace(/^\$/, "");
    if (!/^[A-Z]{1,5}([.-][A-Z]{1,2})?$/.test(symbol)) {
      note.textContent = "Type a ticker like TSLA first.";
      return;
    }
    const text = `/${t.dataset.cmd} ${symbol}`;
    try {
      await navigator.clipboard.writeText(text);
      note.textContent = `Copied "${text}". Paste it into your chat with the desk bot.`;
    } catch {
      note.textContent = `Copy didn't work here; send "${text}" to the desk bot yourself.`;
    }
    e.preventDefault();
    return;
  }
  if (t.dataset.jf) {
    store.set("jf", t.dataset.jf);
    for (const b of document.querySelectorAll("[data-jf]")) b.setAttribute("aria-pressed", String(b === t));
    $("#jlist").innerHTML = journalList();
    return;
  }
  if (t.dataset.copyTrade) {
    const i = [...feed.today, ...feed.recent].find((x) => x.id === t.dataset.copyTrade);
    const note = document.querySelector(
      `[data-copied="${t.dataset.where}-${CSS.escape(t.dataset.copyTrade)}"]`,
    );
    try {
      await navigator.clipboard.writeText(tradeSentence(i));
      if (note) note.textContent = "Copied";
    } catch {
      if (note) note.textContent = "Copy didn't work here; long-press the sentence instead.";
    }
    e.preventDefault();
    return;
  }
  if (t.dataset.call) {
    const all = calls();
    if (t.dataset.call === "undo") delete all[t.dataset.id];
    else all[t.dataset.id] = { choice: t.dataset.call, at: new Date().toISOString() };
    store.set("calls", all);
    render();
    e.preventDefault();
    return;
  }
  if (t.dataset.term) {
    const [title, text] = GLOSSARY[t.dataset.term];
    $("#sheet-title").textContent = title;
    $("#sheet-text").textContent = text;
    $("#sheet").hidden = false;
    $("#sheet-close").focus();
    e.preventDefault();
  } else if (t.id === "sheet-close") $("#sheet").hidden = true;
  else if (t.dataset.set) {
    store.set(t.dataset.set, t.dataset.value);
    applyTheme();
    render();
  } else if (t.id === "copy") {
    const i = [...feed.today, ...feed.recent].find((x) => x.id === t.dataset.id);
    try {
      await navigator.clipboard.writeText(ticketText(i));
      $("#copied").textContent = "Copied";
    } catch {
      $("#copied").textContent = "Copy didn't work here; long-press the numbers instead.";
    }
  } else if (t.id === "tour-again") startTour();
});
$("#sheet").addEventListener("click", (e) => {
  if (e.target.id === "sheet") $("#sheet").hidden = true;
});

const TOUR = [
  [
    "Welcome",
    "This app shows the trading desk's paper ideas. Paper means pretend money: nothing here buys or sells.",
  ],
  [
    "Today",
    "Each card says what to buy, where to sell, and where to get out if it goes wrong. Tap one for its chart and the case against it.",
  ],
  [
    "Words",
    "Tap any dotted word for a plain explanation. Settings switches between Simple, Standard and Expert wording.",
  ],
  [
    "Scorecard",
    "The desk has to finish 50 graded paper trades and beat SPY before real money is even discussed.",
  ],
];
function startTour(step = 0) {
  if (step >= TOUR.length) {
    $("#tour").hidden = true;
    store.set("toured", true);
    return;
  }
  $("#tour-title").textContent = TOUR[step][0];
  $("#tour-text").textContent = TOUR[step][1];
  $("#tour-next").textContent = step === TOUR.length - 1 ? "Done" : "Next";
  $("#tour-next").onclick = () => startTour(step + 1);
  $("#tour-skip").onclick = () => startTour(TOUR.length);
  $("#tour").hidden = false;
  $("#tour-next").focus();
}

function applyTheme() {
  document.documentElement.dataset.theme = store.get("theme", "dark");
}

applyTheme();
window.addEventListener("hashchange", render);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
load();
if (!store.get("toured", false)) startTour();

document.addEventListener("input", (e) => {
  if (e.target.id !== "jq") return;
  store.set("jq", e.target.value);
  $("#jlist").innerHTML = journalList();
});
