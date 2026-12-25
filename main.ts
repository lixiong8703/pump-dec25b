// Entry point: wires the vendored make.fun replay shim to the rotation
// strategy in strategy.ts. All decisions live there; this file only owns
// the protocol handshake so the strategy stays unit-testable and pure.

import { runBot } from './vendor/makefun-bot.ts';
import { PumpRotation } from './strategy.ts';

// One strategy instance for the whole replay: its per-coin memory (peaks,
// flow windows, round-trip counting) is the state the decisions rely on,
// and it is rebuilt from the event stream alone on every run.
const strategy = new PumpRotation();

await runBot({
  onBatch(state, batch) {
    return strategy.onBatch(state, batch);
  },
});
