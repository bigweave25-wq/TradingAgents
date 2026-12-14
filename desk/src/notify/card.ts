// The chart card on each phone alert: a dark trading-style chart of recent price with the entry range,
// stop and targets drawn on it, and the ticker, direction, desk member, hold window and valid-until
// date around it. Drawn as SVG here and turned into a PNG by resvg with the bundled Inter font, so it
// looks the same on any machine. A picture only: nothing here can trade.
import { createRequire } from "node:module";
import { join } from "node:path";
import { clockLabel, dayLabel } from "../core/clock.ts";
import { DESK_ROOT } from "../core/config.ts";
import type { Bar, DeskConfig, Proposal, Side } from "../core/types.ts";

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
  /** Marks the card as a test with made-up levels. */
  test?: boolean;
}

const W = 1200;
const H = 675;
const C = {
  bg: "#0b0f17",
  panel: "#111827",
  grid: "#1f2937",
  axis: "#6b7280",
  text: "#e5e7eb",
  muted: "#9ca3af",
  up: "#22c55e",
  down: "#ef4444",
  entry: "#60a5fa",
  stop: "#ef4444",
  target: "#22c55e",
  test: "#f59e0b",
};

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch] ?? ch,
  );
const money = (x: number) => x.toFixed(2);
const num = (x: number) => x.toFixed(1);

/** The card as SVG. Pure, so it can be tested without rendering. */
export function cardSvg(input: CardInput): string {
  const bars = input.bars.slice(-60);
  const long = input.side === "long";
  const levels = [input.entryLow, input.entryHigh, input.stop, input.target1, input.target2];
  const prices = [...bars.flatMap((b) => [b.high, b.low]), ...levels].filter(Number.isFinite);
  let lo = Math.min(...prices);
  let hi = Math.max(...prices);
  const pad = (hi - lo) * 0.06 || 1;
  lo -= pad;
  hi += pad;

  // Chart area: left of the level labels, below the header, above the footer.
  const x0 = 40;
  const x1 = 920;
  const y0 = 130;
  const y1 = 590;
  const y = (p: number) => y1 - ((p - lo) / (hi - lo)) * (y1 - y0);
  const step = (x1 - x0) / Math.max(bars.length, 1);
  const bodyW = Math.max(2, step * 0.6);

  const out: string[] = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="Inter">`,
    `<rect width="${W}" height="${H}" fill="${C.bg}"/>`,
    `<rect x="${x0 - 16}" y="${y0 - 16}" width="${W - 2 * (x0 - 16)}" height="${y1 - y0 + 32}" rx="14" fill="${C.panel}"/>`,
  );

  // Price grid, labelled on the right edge of the chart.
  for (let i = 0; i <= 5; i++) {
    const p = lo + ((hi - lo) * i) / 5;
    out.push(
      `<line x1="${x0}" x2="${x1}" y1="${y(p).toFixed(1)}" y2="${y(p).toFixed(1)}" stroke="${C.grid}" stroke-width="1"/>`,
      `<text x="${x1 + 8}" y="${(y(p) + 5).toFixed(1)}" font-size="15" fill="${C.axis}">${money(p)}</text>`,
    );
  }

  // Entry range as a band, so a range reads as a range.
  const eTop = y(Math.max(input.entryLow, input.entryHigh));
  const eBot = y(Math.min(input.entryLow, input.entryHigh));
  out.push(
    `<rect x="${x0}" y="${eTop.toFixed(1)}" width="${x1 - x0}" height="${Math.max(2, eBot - eTop).toFixed(1)}" fill="${C.entry}" fill-opacity="0.18"/>`,
  );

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

  // Header: ticker, direction, desk member, risk to reward.
  const risk = Math.abs((input.entryLow + input.entryHigh) / 2 - input.stop);
  const reward = Math.abs(input.target1 - (input.entryLow + input.entryHigh) / 2);
  const dirColor = long ? C.up : C.down;
  out.push(
    `<text x="40" y="78" font-size="54" font-weight="700" fill="${C.text}">${esc(input.symbol)}</text>`,
    `<rect x="${60 + input.symbol.length * 36}" y="40" width="${long ? 112 : 138}" height="44" rx="10" fill="${dirColor}"/>`,
    `<text x="${76 + input.symbol.length * 36}" y="71" font-size="24" font-weight="700" fill="${C.bg}">${long ? "LONG ▲" : "SHORT ▼"}</text>`,
    `<text x="${W - 40}" y="58" font-size="22" font-weight="700" fill="${C.text}" text-anchor="end">Called by ${esc(input.agent)}</text>`,
    `<text x="${W - 40}" y="90" font-size="18" fill="${C.muted}" text-anchor="end">Reward to risk ${risk > 0 ? num(reward / risk) : "–"} : 1 · paper only</text>`,
  );
  if (input.test)
    out.push(
      `<text x="${W / 2}" y="${(y0 + y1) / 2}" font-size="120" font-weight="700" fill="${C.test}" fill-opacity="0.22" text-anchor="middle">TEST</text>`,
    );

  // Footer: hold window and valid-until.
  out.push(
    `<text x="40" y="640" font-size="22" fill="${C.text}">${esc(input.hold)}</text>`,
    `<text x="${W - 40}" y="640" font-size="22" fill="${C.text}" text-anchor="end">${esc(input.valid)}</text>`,
    "</svg>",
  );
  return out.join("\n");
}

const require = createRequire(import.meta.url);
const FONTS = ["Inter-Regular.otf", "Inter-Bold.otf"].map((f) => join(DESK_ROOT, "assets", "fonts", f));

/** The card as a PNG, ready to send as a Telegram photo. */
export function cardPng(input: CardInput): Uint8Array {
  const { Resvg } = require("@resvg/resvg-js") as typeof import("@resvg/resvg-js");
  const resvg = new Resvg(cardSvg(input), {
    font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: "Inter" },
    background: C.bg,
  });
  return resvg.render().asPng();
}

/** The next weekday after `date` (YYYY-MM-DD). Market holidays aren't known here. */
export function nextWeekday(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  do d.setUTCDate(d.getUTCDate() + 1);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}

const titleCase = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The card for a logged idea, from its levels and the symbol's recent bars. */
export function alertCard(p: Proposal, bars: Bar[], config: DeskConfig, test = false): CardInput {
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
    hold: `Day trade · out by ${clockLabel(config.outBy)} ${config.timezoneLabel}`,
    valid: `Valid ${dayLabel(nextWeekday(p.basedOn))} only`,
    test,
  };
}
