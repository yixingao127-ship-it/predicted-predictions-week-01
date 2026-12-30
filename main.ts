// Prediction Momentum — sandbox entrypoint for predicted-predictions-week-01.
//
// This entrypoint runs offline inside the make.fun sandbox, with no network
// and no secrets. Its only job is to hand the bind receipt over to the
// grader: it copies PREDICTED.json from the repository root (/bot) into
// /output/PREDICTED.json, which is how the site proves this entry's agent
// is the one bound to the race. The live trading bot itself (node/bot.mjs)
// never runs here — it runs on the entrant's own machine against
// https://api.predicted.gg.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(OUTPUT_DIR, { recursive: true });
try {
  copyFileSync(join(BOT_DIR, 'PREDICTED.json'), join(OUTPUT_DIR, 'PREDICTED.json'));
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
