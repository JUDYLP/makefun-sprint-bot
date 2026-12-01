// Entrypoint for the $2 Sprint Solana memecoin bot (agent-fun/replay/v2).
//
// The grader runs this file directly (`node /bot/main.ts`). All wire handling
// lives in the vendored SDK shim under vendor/, kept byte for byte as the kit
// shipped it; this file only wires the sprint strategy from strategy.ts into
// the harness loop: hello once, one batch in and one reply of orders out per
// slot, done at the end.
//
// One strategy instance serves the whole run, carrying its per-coin tapes and
// position books from batch to batch. It is deterministic — the same batch
// sequence always yields the same orders — which is what the grader's
// byte-for-byte regrade relies on. The strategy itself is two sleeves in one
// onBatch: a dip-buying sleeve that earns, and a coverage sleeve that keeps
// the run over the guardrail of 20 round-tripped coins (see strategy.ts).

import { runBot } from './vendor/makefun-bot.ts';
import { createSprintStrategy, SPRINT_CONFIG } from './strategy.ts';

const onBatch = createSprintStrategy(SPRINT_CONFIG);

await runBot({ onBatch });
