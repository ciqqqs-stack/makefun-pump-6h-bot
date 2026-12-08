// Entry point: run the reserve-rider strategy on agent-fun/replay/v2.
// The grader runs `node /bot/main.ts`; the SDK shim is vendored beside it.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
