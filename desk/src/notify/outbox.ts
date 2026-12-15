/**
 * One message instead of many. Parts collected during a run go out together, joined by blank lines and
 * split only where a message would pass Telegram's limit, never inside a part unless one part alone is
 * too long. Used for the evening results and the weekly league report, so the phone buzzes once.
 */

/** Telegram's limit is 4096 characters; this leaves room for the header. */
export const MESSAGE_MAX = 3900;

/** Splits parts into messages of at most `max` characters, keeping parts whole where they fit. */
export function chunk(parts: readonly string[], max = MESSAGE_MAX): string[] {
  const out: string[] = [];
  let cur = "";
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) continue;
    const pieces: string[] = [];
    for (let i = 0; i < part.length; i += max) pieces.push(part.slice(i, i + max));
    for (const p of pieces) {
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
   * Returns true when every message went.
   */
  async flush(header: string, send: (text: string) => Promise<unknown>): Promise<boolean> {
    if (!this.parts.length) return true;
    const messages = chunk([header, ...this.parts]);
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
