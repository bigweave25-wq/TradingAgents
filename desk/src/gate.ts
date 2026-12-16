// The gate job in desk.yml: decides whether GitHub's scheduled run goes on to the desk job, before it
// can take a place in the desk's queue (flow/trigger.ts, gateDecision). desk.yml checks out only this
// file and flow/trigger.ts, so neither may import anything else at run time. On any error the run
// goes ahead: losing a run is worse than a spare one.
import { appendFileSync } from "node:fs";
import { gateDecision } from "./flow/trigger.ts";

let go = true;
let why: string;
try {
  ({ go, why } = gateDecision(process.env, new Date()));
} catch (error) {
  why = `The gate could not decide (${(error as Error).message}), so the run goes ahead.`;
}
console.log(why);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `go=${go}\n`);
