// SPDX-License-Identifier: MIT
import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

// Deterministic by construction: no clock, no randomness, no env reads.
await runBot(createBot());
