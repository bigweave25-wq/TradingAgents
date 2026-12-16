// The chart card on each phone alert, in the phone app's colors: a trading-style chart of recent price with the entry range,
// stop and targets drawn on it, and the ticker, direction, desk member, hold window and valid-until
// date around it. Drawn as SVG here and turned into a PNG by resvg with the bundled Inter font, so it
// looks the same on any machine. A picture only: nothing here can trade.
import { createRequire } from "node:module";
import { join } from "node:path";
import { nextTradingDay, outByFor } from "../core/calendar.ts";
import { clockLabel, dayLabel } from "../core/clock.ts";
import { DESK_ROOT } from "../core/config.ts";
import type { Bar, DeskConfig, Proposal, Side } from "../core/types.ts";
import type { LikelyRange } from "../engine/range.ts";

export interface CardInput {
  symbol: string;
  side: Side;
  /** The desk member who called it, e.g. "Rico". */
  agent: string;
  /** Recent daily bars, oldest first; the card shows the last 60. */
  bars: Bar[];
  entryLow: number;
  entryHigh: number;
  stop: number;
  target1: number;
  target2: number;
  /** e.g. "Day trade · out by 1:45 PM MT". */
  hold: string;
  /** e.g. "Valid Tue Dec 15 only". */
  valid: string;
  /** The 1-10 score, drawn as a meter. */
  score?: number;
  /** The likely 5-day range, drawn as a band at the chart's right edge. */
  range?: LikelyRange | null;
  /** Marks the card as a test with made-up levels. */
  test?: boolean;
  /** The day's top pick (flow/topPick.ts): a gold badge beside the Buy or Short badge. */
  topPick?: boolean;
}

const W = 1200;
const H = 675;
/** The phone app's colors, so a card looks like the app. */
export const C = {
  bg: "#0a1128",
  panel: "#101a3a",
  line: "#2d3864",
  axis: "#9aacc7",
  text: "#ffffff",
  muted: "#9aacc7",
  heading: "#a8b8f8",
  label: "#38d0e8",
  up: "#30c088",
  down: "#f05050",
  entry: "#5888e8",
  stop: "#f08038",
  target: "#30c088",
  range: "#9878f0",
  warn: "#f0b030",
  test: "#f0b030",
};
const STRIPES = ["#38d0e8", "#30c088", "#9878f0", "#5888e8", "#f0b030", "#f08038"];

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
const money = (x: number) => x.toFixed(2);
const num = (x: number) => x.toFixed(1);

/** The six-color stripe across the top of every card, as in the app. */
const stripe = () =>
  STRIPES.map((c, i) => `<rect x="${(W / 6) * i}" y="0" width="${W / 6}" height="8" fill="${c}"/>`).join("");

/** Meter color: green for a strong score, amber for middling, red for weak. */
export const meterColor = (score: number) => (score >= 7 ? C.up : score >= 4 ? C.warn : C.down);

/** Score as text: whole numbers plain, anything else to two places. */
const scoreLabel = (score: number) => (Number.isInteger(score) ? String(score) : score.toFixed(2));

/** The score block at the top right: label, number and a ten-step meter. */
function scoreMeter(score: number): string {
  const seg = 22;
  const gap = 4;
  const x0 = W - 40 - (seg * 10 + gap * 9);
  const color = meterColor(score);
  const out = [
    `<text x="${W - 40}" y="44" font-size="15" font-weight="700" fill="${C.label}" text-anchor="end" letter-spacing="2">SCORE</text>`,
    `<text x="${W - 40}" y="90" font-size="40" font-weight="700" fill="${C.heading}" text-anchor="end">${scoreLabel(score)}<tspan font-size="22" fill="${C.muted}">/10</tspan></text>`,
  ];
  for (let i = 0; i < 10; i++) {
    // A part-filled step shows the fraction, so 7.5 reads as more than 7.
    const fill = Math.max(0, Math.min(1, score - i));
    const x = x0 + i * (seg + gap);
    out.push(`<rect x="${x}" y="104" width="${seg}" height="12" rx="3" fill="${C.line}"/>`);
    if (fill > 0)
      out.push(
        `<rect x="${x}" y="104" width="${(seg * fill).toFixed(1)}" height="12" rx="3" fill="${color}"/>`,
      );
  }
  return out.join("\n");
}

/** The card as SVG. Pure, so it can be tested without rendering. */
export function cardSvg(input: CardInput): string {
  const bars = input.bars.slice(-60);
  const long = input.side === "long";
  const levels = [input.entryLow, input.entryHigh, input.stop, input.target1, input.target2];
  const rangeLevels = input.range ? [input.range.low, input.range.high] : [];
  const prices = [...bars.flatMap((b) => [b.high, b.low]), ...levels, ...rangeLevels].filter(Number.isFinite);
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  const pad = (hi - lo) * 0.06 || 1;
  lo -= pad;
  hi += pad;

  // Chart area: left of the level labels, below the header, above the footer.
  const x0 = 40;
  const x1 = 920;
  const y0 = 160;
  const y1 = 585;
  const y = (p: number) => y1 - ((p - lo) / (hi - lo)) * (y1 - y0);
  // The last 30px stay free for the likely-range band.
  const step = (x1 - 30 - x0) / Math.max(bars.length, 1);
  const bodyW = Math.max(2, step * 0.6);

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Inter">`,
    `<rect width="${W}" height="${H}" fill="${C.bg}"/>`,
    stripe(),
    `<rect x="${x0 - 16}" y="${y0 - 16}" width="${W - 2 * (x0 - 16)}" height="${y1 - y0 + 32}" rx="14" fill="${C.panel}" stroke="${C.line}" stroke-width="1.5"/>`,
  );

  // Price grid, labelled on the right edge of the chart.
  for (let i = 0; i <= 5; i++) {
    const p = lo + ((hi - lo) * i) / 5;
    out.push(
      `<line x1="${x0}" x2="${x1}" y1="${y(p).toFixed(1)}" y2="${y(p).toFixed(1)}" stroke="${C.line}" stroke-width="1"/>`,
      `<text x="${x1 + 8}" y="${(y(p) + 5).toFixed(1)}" font-size="15" fill="${C.axis}">${money(p)}</text>`,
    );
  }

  // Entry range as a band, so a range reads as a range.
  const eTop = y(Math.max(input.entryLow, input.entryHigh));
  const eBot = y(Math.min(input.entryLow, input.entryHigh));
  out.push(
    `<rect x="${x0}" y="${eTop.toFixed(1)}" width="${x1 - x0}" height="${Math.max(2, eBot - eTop).toFixed(1)}" fill="${C.entry}" fill-opacity="0.18"/>`,
  );

  // The likely range: a purple band at the right edge of the chart, where tomorrow's bars would go.
  if (input.range) {
    const rTop = y(input.range.high);
    const rBot = y(input.range.low);
    out.push(
      `<rect x="${x1 - 20}" y="${rTop.toFixed(1)}" width="12" height="${Math.max(2, rBot - rTop).toFixed(1)}" rx="4" fill="${C.range}" fill-opacity="0.75"/>`,
    );
  }

  // Candles.
  bars.forEach((b, i) => {
    const cx = x0 + step * (i + 0.5);
    const color = b.close >= b.open ? C.up : C.down;
    const top = y(Math.max(b.open, b.close));
    const h = Math.max(1, y(Math.min(b.open, b.close)) - top);
    out.push(
      `<line x1="${cx.toFixed(1)}" x2="${cx.toFixed(1)}" y1="${y(b.high).toFixed(1)}" y2="${y(b.low).toFixed(1)}" stroke="${color}" stroke-width="1.5"/>`,
      `<rect x="${(cx - bodyW / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${bodyW.toFixed(1)}" height="${h.toFixed(1)}" fill="${color}"/>`,
    );
  });

  // Level lines with pill labels at the right. Labels are nudged apart when levels sit close together.
  const lines = [
    { label: "TARGET 2", price: input.target2, color: C.target, dash: "" },
    { label: "TARGET 1", price: input.target1, color: C.target, dash: "" },
    {
      label: "ENTRY",
      price: (input.entryLow + input.entryHigh) / 2,
      text: `${money(input.entryLow)}–${money(input.entryHigh)}`,
      color: C.entry,
      dash: "",
    },
    { label: "STOP", price: input.stop, color: C.stop, dash: "8 6" },
  ].sort((a, b) => b.price - a.price);
  const pillH = 30;
  const placed: number[] = [];
  for (const l of lines) {
    let ly = y(l.price);
    const prev = placed.at(-1);
    if (prev !== undefined && ly - prev < pillH + 4) ly = prev + pillH + 4;
    placed.push(ly);
    const caption = `${l.label} ${l.text ?? money(l.price)}`;
    const pillW = Math.round(caption.length * 9.4 + 22);
    out.push(
      `<line x1="${x0}" x2="${x1}" y1="${y(l.price).toFixed(1)}" y2="${y(l.price).toFixed(1)}" stroke="${l.color}" stroke-width="2.5"${l.dash ? ` stroke-dasharray="${l.dash}"` : ""}/>`,
      `<line x1="${x1}" x2="${W - 24 - pillW}" y1="${y(l.price).toFixed(1)}" y2="${ly.toFixed(1)}" stroke="${l.color}" stroke-width="1.5"/>`,
      `<rect x="${W - 24 - pillW}" y="${(ly - pillH / 2).toFixed(1)}" width="${pillW}" height="${pillH}" rx="7" fill="${l.color}"/>`,
      `<text x="${W - 24 - pillW / 2}" y="${(ly + 6).toFixed(1)}" font-size="15" font-weight="700" fill="${C.bg}" text-anchor="middle">${esc(caption)}</text>`,
    );
  }

  // Header: ticker, Buy or Short badge, desk member and reward to risk; the score meter at the right.
  const risk = Math.abs((input.entryLow + input.entryHigh) / 2 - input.stop);
  const reward = Math.abs(input.target1 - (input.entryLow + input.entryHigh) / 2);
  const dirColor = long ? C.up : C.range;
  const badgeX = 56 + input.symbol.length * 42;
  out.push(
    `<text x="40" y="88" font-size="56" font-weight="700" fill="${C.text}">${esc(input.symbol)}</text>`,
    `<rect x="${badgeX}" y="46" width="${long ? 104 : 136}" height="46" rx="23" fill="${dirColor}"/>`,
    `<text x="${badgeX + (long ? 52 : 68)}" y="77" font-size="24" font-weight="700" fill="${C.bg}" text-anchor="middle">${long ? "BUY ▲" : "SHORT ▼"}</text>`,
    `<text x="40" y="126" font-size="19" fill="${C.muted}">Called by <tspan fill="${C.heading}" font-weight="700">${esc(input.agent)}</tspan> · Reward to risk ${risk > 0 ? num(reward / risk) : "–"} : 1 · paper only</text>`,
  );
  if (input.topPick) {
    const x = badgeX + (long ? 104 : 136) + 14;
    out.push(
      `<rect x="${x}" y="46" width="196" height="46" rx="23" fill="${C.warn}"/>`,
      `<text x="${x + 98}" y="77" font-size="22" font-weight="700" fill="${C.bg}" text-anchor="middle">★ TOP PICK</text>`,
    );
  }
  if (input.score !== undefined) out.push(scoreMeter(input.score));
  if (input.test)
    out.push(
      `<text x="${W / 2}" y="${(y0 + y1) / 2}" font-size="120" font-weight="700" fill="${C.test}" fill-opacity="0.22" text-anchor="middle">TEST</text>`,
    );

  // Footer: hold window, likely range and valid-until.
  out.push(`<text x="40" y="640" font-size="22" fill="${C.text}">${esc(input.hold)}</text>`);
  if (input.range)
    out.push(
      `<text x="${W / 2}" y="640" font-size="20" fill="${C.range}" text-anchor="middle" font-weight="700">Likely ${input.range.days}-day range ${money(input.range.low)}–${money(input.range.high)}</text>`,
    );
  out.push(
    `<text x="${W - 40}" y="640" font-size="22" fill="${C.text}" text-anchor="end">${esc(input.valid)}</text>`,
    "</svg>",
  );
  return out.join("\n");
}

export interface FollowInput {
  symbol: string;
  side: Side;
  /** "target" for a win, "stop" for a stop-out. */
  kind: "target" | "stop";
  r: number;
  fill: number | null;
  exit: number | null;
  /** e.g. "Tue, Dec 15". */
  day: string;
}

/** The small card for a follow-up: green for a target hit, orange for a stop. Pure, like cardSvg. */
export function followSvg(f: FollowInput): string {
  const w = W;
  const h = 500;
  const win = f.kind === "target";
  const accent = win ? C.up : C.stop;
  const long = f.side === "long";
  const r = `${f.r >= 0 ? "+" : ""}${f.r.toFixed(2)}R`;
  const prices = f.fill !== null && f.exit !== null ? `Filled ${money(f.fill)} · out ${money(f.exit)}` : "";
  const badgeX = 56 + f.symbol.length * 42;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" font-family="Inter">`,
    `<rect width="${w}" height="${h}" fill="${C.bg}"/>`,
    stripe(),
    `<text x="40" y="96" font-size="56" font-weight="700" fill="${C.text}">${esc(f.symbol)}</text>`,
    `<rect x="${badgeX}" y="54" width="${long ? 104 : 136}" height="46" rx="23" fill="${long ? C.up : C.range}"/>`,
    `<text x="${badgeX + (long ? 52 : 68)}" y="85" font-size="24" font-weight="700" fill="${C.bg}" text-anchor="middle">${long ? "BUY ▲" : "SHORT ▼"}</text>`,
    `<text x="${w - 40}" y="88" font-size="22" fill="${C.muted}" text-anchor="end">${esc(f.day)}</text>`,
    `<rect x="40" y="140" width="${w - 80}" height="260" rx="18" fill="${accent}" fill-opacity="0.14" stroke="${accent}" stroke-width="3"/>`,
    `<text x="80" y="230" font-size="60" font-weight="700" fill="${accent}" letter-spacing="2">${win ? "TARGET HIT" : "STOPPED OUT"}</text>`,
    `<text x="${w - 80}" y="300" font-size="110" font-weight="700" fill="${C.text}" text-anchor="end">${r}</text>`,
    `<text x="80" y="300" font-size="26" fill="${C.muted}">${esc(prices)}</text>`,
    `<text x="80" y="360" font-size="24" fill="${C.heading}">${win ? "The plan worked." : "The small loss was the plan."}</text>`,
    `<text x="40" y="460" font-size="20" fill="${C.muted}">Paper money, not advice</text>`,
    "</svg>",
  ].join("\n");
}
const require = createRequire(import.meta.url);
const FONTS = ["Inter-Regular.otf", "Inter-Bold.otf"].map((f) => join(DESK_ROOT, "assets", "fonts", f));

function toPng(svg: string): Uint8Array {
  const { Resvg } = require("@resvg/resvg-js") as typeof import("@resvg/resvg-js");
  const resvg = new Resvg(svg, {
    font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: "Inter" },
    background: C.bg,
  });
  return resvg.render().asPng();
}

/** The card as a PNG, ready to send as a Telegram photo. */
export const cardPng = (input: CardInput): Uint8Array => toPng(cardSvg(input));

/** The follow-up card as a PNG. */
export const followPng = (input: FollowInput): Uint8Array => toPng(followSvg(input));

const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The card for a logged idea, from its levels and the symbol's recent bars. */
export function alertCard(
  p: Proposal,
  bars: Bar[],
  config: DeskConfig,
  test = false,
  extra: { score?: number; range?: LikelyRange | null } = {},
): CardInput {
  const session = nextTradingDay(p.basedOn);
  return {
    symbol: p.symbol,
    side: p.side,
    agent: titleCase(p.agent),
    bars: bars.filter((b) => b.date <= p.basedOn),
    entryLow: p.entryLow,
    entryHigh: p.entryHigh,
    stop: p.stop,
    target1: p.target1,
    target2: p.target2,
    hold: `Day trade · out by ${clockLabel(outByFor(session, config.outBy, config.timezone))} ${config.timezoneLabel}`,
    valid: `Valid ${dayLabel(session)} only`,
    test,
    ...extra,
  };
}
