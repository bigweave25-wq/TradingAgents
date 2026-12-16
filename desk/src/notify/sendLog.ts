// Every phone message one desk run sends, counted. Each kind of message logs one line, "sent ok" or
// "failed", and a run with any failed send ends red (exit 1) once its work is done, so the workflow and
// the health monitor hear of it. The run's ledger is saved either way (desk.yml saves it on failure too).
// Error text from Telegram never holds the bot token (notify/telegram.ts), so these lines are safe in a
// public log.

export class SendLog {
  private readonly failures: string[] = [];
  private ok = 0;
  private readonly log: (line: string) => void;

  constructor(log: (line: string) => void = (line) => console.log(line)) {
    this.log = log;
  }

  /**
   * Runs one send, or a batch that returns false when any part failed. Logs one line and never throws:
   * a failed message must not stop the rest of the run.
   */
  async send(label: string, fn: () => Promise<unknown>): Promise<boolean> {
    try {
      const result = await fn();
      if (result === false) {
        this.fail(label, "part of it did not go");
        return false;
      }
      this.ok++;
      this.log(`Phone: ${label}: sent ok.`);
      return true;
    } catch (error) {
      this.fail(label, (error as Error).message);
      return false;
    }
  }

  /**
   * Like `send`, but throws when it failed, for a caller that must not mark the message done. The
   * error thrown is the send's own, so the caller can tell a message that went in part.
   */
  async must(label: string, fn: () => Promise<unknown>): Promise<void> {
    let failure: unknown = null;
    const ok = await this.send(label, async () => {
      try {
        return await fn();
      } catch (error) {
        failure = error;
        throw error;
      }
    });
    if (!ok) throw failure ?? new Error(`${label} not sent`);
  }

  /** Sends done elsewhere: how many went and how many failed. */
  note(label: string, sent: number, failed: number): void {
    this.ok += sent;
    if (failed > 0) this.fail(label, `${failed} of ${sent + failed} not sent`);
    else if (sent > 0) this.log(`Phone: ${label}: sent ok (${sent}).`);
  }

  private fail(label: string, why: string): void {
    this.failures.push(label);
    this.log(`Phone: ${label}: failed (${why}).`);
  }

  /** Sends that failed this run. */
  get failed(): number {
    return this.failures.length;
  }

  /** Sends that went this run. */
  get sent(): number {
    return this.ok;
  }

  /** The run's closing line when anything failed, else null. */
  summary(): string | null {
    if (!this.failures.length) return null;
    return `Phone: ${this.failures.length} send${this.failures.length === 1 ? "" : "s"} failed this run (${[...new Set(this.failures)].join(", ")}). The run ends red so the health check hears of it.`;
  }
}

/**
 * On GitHub Actions, the scan, the 15-minute scan and the evening review must reach the phone: without
 * the bot token or the chat ID they would run green and send nothing. Returns why the run must stop, or
 * null. Run by hand on your own machine, the desk still works without them.
 */
export function phoneSetupMissing(command: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!["scan", "intraday", "review"].includes(command)) return null;
  if (!env.GITHUB_ACTIONS && !env.CI) return null;
  const missing = [
    (env.TELEGRAM_BOT_TOKEN ?? env.telegram_bot_token ?? "").trim() ? null : "TELEGRAM_BOT_TOKEN",
    (env.TELEGRAM_CHAT_ID ?? env.telegram_chat_id ?? "").trim() ? null : "TELEGRAM_CHAT_ID",
  ].filter((x): x is string => x !== null);
  if (!missing.length) return null;
  return `Phone alerts are not set up: the ${missing.join(" and ")} secret${missing.length === 1 ? " is" : "s are"} missing. Add ${missing.length === 1 ? "it" : "them"} under Settings > Secrets and variables > Actions. Nothing was scanned, so nothing was lost.`;
}
