/**
 * One message instead of many. Parts collected during a run go out together, joined by blank lines and
 * split only where a message would pass Telegram's limit, never inside a part unless one part alone is
 * too long. Used for the evening results and the weekly league report, so the phone buzzes once.
 */

/** Telegram's limit is 4096 characters; this leaves room for the header. */
export const MESSAGE_MAX = 3900;

/**
 * Splits parts into messages of at most `max` characters, keeping parts whole where they fit. With
 * `html`, a cut never lands inside an HTML tag or entity; plain text is cut only at its breaks.
 */
export function chunk(parts: readonly string[], max = MESSAGE_MAX, html = false): string[] {
  const out: string[] = [];
  let cur = "";
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    for (const p of splitLong(part, max, html)) {
      if (cur && cur.length + 2 + p.length > max) {
        out.push(cur);
        cur = "";
      }
      cur = cur ? `${cur}\n\n${p}` : p;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Moves a cut back so it never lands inside an HTML tag ("<b>") or entity ("&amp;"). */
function safeCut(text: string, cut: number): number {
  const lt = text.lastIndexOf("<", cut - 1);
  if (lt > text.lastIndexOf(">", cut - 1)) cut = lt;
  const amp = text.lastIndexOf("&", cut - 1);
  if (amp >= 0 && cut - amp <= 10 && /^&#?\w*$/.test(text.slice(amp, cut))) cut = amp;
  return cut;
}

/**
 * Splits one text longer than `max` at its last blank line that fits, else its last line break, else
 * its last space, else anywhere. With `html`, a cut never lands inside an HTML tag or entity. Plain
 * text gets no such guard: there, "<" and "&" are just characters ("win rate < 40%", "AT&T").
 */
export function splitLong(text: string, max: number, html = false): string[] {
  const guard = html ? safeCut : (_: string, cut: number) => cut;
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = -1;
    for (const sep of ["\n\n", "\n", " "]) {
      const i = rest.lastIndexOf(sep, max);
      const at = i > 0 ? guard(rest, i) : 0;
      if (at > 0) {
        cut = at;
        break;
      }
    }
    if (cut <= 0) cut = guard(rest, max);
    if (cut <= 0) cut = max;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

export class Outbox {
  private readonly parts: string[] = [];

  add(...parts: readonly (string | null | undefined)[]): void {
    for (const p of parts) if (p?.trim()) this.parts.push(p);
  }

  get size(): number {
    return this.parts.length;
  }

  /**
   * Sends everything as as few messages as fit, the header on the first. Nothing is sent when empty.
   * Returns true when every message went. `html` says the parts are Telegram HTML.
   */
  async flush(header: string, send: (text: string) => Promise<unknown>, html = false): Promise<boolean> {
    if (!this.parts.length) return true;
    const messages = chunk([header, ...this.parts], MESSAGE_MAX, html);
    let ok = true;
    for (const m of messages) {
      try {
        await send(m);
      } catch (error) {
        ok = false;
        console.error(`  telegram: ${(error as Error).message}`);
      }
    }
    this.parts.length = 0;
    return ok;
  }
}
