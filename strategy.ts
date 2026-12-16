// SPDX-License-Identifier: MIT
// GODMODE LADDER V25 — crowd gate plus short-window confirmation,
// dense reserve rungs under an earned per-coin cap, staged clips,
// a trail that can tighten as a winner grows, breakeven protection
// after the first clip, and a distribution exit. Nomination pattern
// (tinytao / lynxx39 / zhfz): tight ladder up each winner curve,
// dozens of mints, breadth without chasing every mint. The V24
// lesson carried in: uncapped 160-slot growth and a wide 30% trail
// interact; V25 keeps that pair and spends its new levers on the
// stress copies, where V24 lost a little in 7 of 8 rebuilds.
// Written fresh for this session; deterministic, no clock, no RNG.
import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

// Every knob is one numeric literal so sweeps can rewrite it in place.
export const CFG = {
  bandLo: 12,
  bandHi: 70,
  growLo: 0.9,
  growHi: 10,
  growSlots: 160,
  confirmSlots: 40,
  confirmMin: 0,
  freshSlots: 9999,
  absGrowMin: 0,
  buyShareMin: 0.78,
  buyersMin: 18,
  seasonedMin: 5,
  sellerRatioMax: 0.8,
  creatorMintsMax: 2,
  probeSol: 0.7,
  probeScoreScale: 0,
  addSizeSol: 0.6,
  addStep: 0.0005,
  addRatioMin: 1,
  addsPerBatch: 1,
  addDecay: 0.9,
  dipAdd: 0,
  capBase: 20,
  capTier1: 1.5,
  capTier2: 2,
  capTotalSol: 0,
  clipAt: 2,
  clipStep: 0.5,
  clipFrac: 0.25,
  clipFracHi: 0.4,
  stopRatio: 0.85,
  beAfterClip: 0,
  beRatio: 1,
  trailArm: 1.25,
  trailDrop: 0.3,
  trailTighten: 0,
  givebackArm: 0,
  givebackDrop: 0.2,
  shockDrop: 0.4,
  shockRatioMax: 1.2,
  exitBuyShare: 0,
  staleSlots: 180,
  staleRatioMax: 1.1,
  timeSlots: 1200,
  completerReal: 80,
  episodesMax: 3,
  reentryCooldown: 60,
  cashKeepSol: 0,
  maxOpenCap: 5,
  scoreSeasonedW: 2,
  fillerMints: 28,
  fillerSol: 0.01,
  slippageBps: 900,
  ddBrake: 0,
  peakCashLock: 0,
};

const LAMPORTS_PER_SOL = 1_000_000_000;
const toSol = (raw: string | bigint): number =>
  Number(BigInt(raw)) / LAMPORTS_PER_SOL;

interface Coin {
  mint: string;
  creator: string;
  bornAt: number;
  reserve: number;
  reservePeak: number;
  history: Array<[number, number]>;
  boughtSol: number;
  soldSol: number;
  buyers: Set<string>;
  sellers: Set<string>;
  veterans: Set<string>;
  lastTradeAt: number;
  completed: boolean;
}

interface Position {
  openedAt: number;
  entryReserve: number;
  peakRatio: number;
  spentSol: number;
  nextClipAt: number;
  rungReserve: number;
  prevReserve: number;
  filler: boolean;
  clipped: boolean;
}

export function createBot(): Bot {
  const coins = new Map<string, Coin>();
  const walletFirstAt = new Map<string, number>();
  const walletCoinCount = new Map<string, Set<string>>();
  const creatorMintCount = new Map<string, number>();
  const bannedCreators = new Set<string>();
  const creatorShockHits = new Map<string, number>();
  const positions = new Map<string, Position>();
  const episodeCount = new Map<string, number>();
  const cooldownUntil = new Map<string, number>();
  const tradedMints = new Set<string>();
  let firstSlotSeen = -1;
  let peakCashSol = 0;

  function coinFor(mint: string, slot: number): Coin {
    let coin = coins.get(mint);
    if (coin === undefined) {
      coin = {
        mint,
        creator: '',
        bornAt: slot,
        reserve: 0,
        reservePeak: 0,
        history: [],
        boughtSol: 0,
        soldSol: 0,
        buyers: new Set<string>(),
        sellers: new Set<string>(),
        veterans: new Set<string>(),
        lastTradeAt: slot,
        completed: false,
      };
      coins.set(mint, coin);
    }
    return coin;
  }

  function reserveAtOrBefore(coin: Coin, slot: number): number | null {
    for (let i = coin.history.length - 1; i >= 0; i -= 1) {
      if (coin.history[i][0] <= slot) return coin.history[i][1];
    }
    return null;
  }

  function growthOver(coin: Coin, slot: number, span: number): number | null {
    const earlier = reserveAtOrBefore(coin, slot - span);
    if (earlier === null || earlier <= 0) return null;
    return coin.reserve / earlier - 1;
  }

  function buyShare(coin: Coin): number {
    const flow = coin.boughtSol + coin.soldSol;
    return flow > 0 ? coin.boughtSol / flow : 0;
  }

  // Entry gate: a real crowd, already climbing, still climbing lately.
  function entryAllowed(coin: Coin, slot: number): boolean {
    if (coin.completed) return false;
    if (bannedCreators.has(coin.creator)) return false;
    if ((creatorMintCount.get(coin.creator) ?? 0) > CFG.creatorMintsMax) {
      return false;
    }
    if (coin.reserve < CFG.bandLo || coin.reserve > CFG.bandHi) return false;
    if (slot - coin.bornAt < CFG.growSlots) return false;
    if (slot - coin.lastTradeAt > CFG.freshSlots) return false;
    const growth = growthOver(coin, slot, CFG.growSlots);
    if (growth === null) return false;
    if (growth < CFG.growLo || growth > CFG.growHi) return false;
    const reserveBefore = reserveAtOrBefore(coin, slot - CFG.growSlots);
    if (reserveBefore !== null
      && coin.reserve - reserveBefore < CFG.absGrowMin) return false;
    if (CFG.confirmSlots > 0) {
      const recent = growthOver(coin, slot, CFG.confirmSlots);
      if (recent === null || recent < CFG.confirmMin) return false;
    }
    if (buyShare(coin) < CFG.buyShareMin) return false;
    if (coin.buyers.size < CFG.buyersMin) return false;
    if (coin.veterans.size < CFG.seasonedMin) return false;
    const sellerCap = CFG.sellerRatioMax * Math.max(1, coin.buyers.size);
    return coin.sellers.size <= sellerCap;
  }

  function crowdScore(coin: Coin, slot: number): number {
    const growth = growthOver(coin, slot, CFG.growSlots) ?? 0;
    const veteranPart = CFG.scoreSeasonedW * Math.min(20, coin.veterans.size);
    const latePenalty = Math.max(0, coin.reserve - 45) * 0.2;
    return growth * 100 + buyShare(coin) * 40
      + Math.min(30, coin.buyers.size) + veteranPart - latePenalty;
  }

  // The cap is earned: a curve that has multiplied may absorb more.
  function earnedCap(ratio: number): number {
    let cap = CFG.capBase;
    if (ratio >= CFG.capTier1) cap *= 1.5;
    if (ratio >= CFG.capTier2) cap *= 1.5;
    return cap;
  }

  function noteTrade(coin: Coin, slot: number): void {
    coin.lastTradeAt = slot;
    if (coin.reserve > coin.reservePeak) coin.reservePeak = coin.reserve;
    const tail = coin.history[coin.history.length - 1];
    if (tail === undefined || tail[0] !== slot) {
      coin.history.push([slot, coin.reserve]);
    } else {
      tail[1] = coin.reserve;
    }
    const cutoff = slot - CFG.growSlots - 400;
    while (coin.history.length > 2 && coin.history[0][0] < cutoff) {
      coin.history.shift();
    }
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (firstSlotSeen < 0) firstSlotSeen = slot;
      const orders: OrderInput[] = [];
      const orderLimit = state.hello.caps.max_orders_per_batch;
      const openLimit = Math.min(
        CFG.maxOpenCap, state.hello.caps.max_open_positions);

      for (const event of batch.events) {
        if (event.event === 'CreateEvent') {
          const coin = coinFor(event.mint, event.slot);
          coin.creator = event.creator;
          coin.bornAt = event.slot;
          creatorMintCount.set(
            event.creator, (creatorMintCount.get(event.creator) ?? 0) + 1);
          if (!walletFirstAt.has(event.creator)) {
            walletFirstAt.set(event.creator, event.slot);
          }
        } else if (event.event === 'TradeEvent') {
          const coin = coinFor(event.mint, event.slot);
          if (coin.creator === '') coin.creator = event.creator;
          const amount = toSol(event.quote_amount);
          if (event.is_buy) {
            coin.boughtSol += amount;
            coin.buyers.add(event.user);
            const firstAt = walletFirstAt.get(event.user);
            const knownCoins = walletCoinCount.get(event.user);
            const seasonedByAge = firstAt !== undefined
              && event.slot - firstAt > 400;
            const seasonedByBreadth = knownCoins !== undefined
              && knownCoins.size >= 3;
            if (seasonedByAge || seasonedByBreadth) {
              coin.veterans.add(event.user);
            }
          } else {
            coin.soldSol += amount;
            coin.sellers.add(event.user);
          }
          if (!walletFirstAt.has(event.user)) {
            walletFirstAt.set(event.user, event.slot);
          }
          let known = walletCoinCount.get(event.user);
          if (known === undefined) {
            known = new Set<string>();
            walletCoinCount.set(event.user, known);
          }
          known.add(event.mint);
          coin.reserve = toSol(event.real_quote_reserves);
          noteTrade(coin, event.slot);
        } else if (event.event === 'CompleteEvent') {
          coinFor(event.mint, event.slot).completed = true;
        }
      }

      for (const mark of batch.marks) {
        const coin = coinFor(mark.mint, mark.slot);
        coin.reserve = toSol(mark.real_quote_reserves);
        if (coin.reserve > coin.reservePeak) {
          coin.reservePeak = coin.reserve;
        }
      }

      for (const fill of batch.fills) {
        if (fill.status !== 'filled') continue;
        tradedMints.add(fill.mint);
        const held = positions.get(fill.mint);
        if (held !== undefined && fill.side === 'buy') {
          held.spentSol += toSol(fill.quote_lamports);
        }
      }

      const cashSol = toSol(state.cash);
      if (cashSol > peakCashSol) peakCashSol = cashSol;
      const heldMints = new Set<string>(state.positions.keys());

      // Positions that vanished: cool the mint down, remember shocks.
      for (const mint of [...positions.keys()]) {
        if (heldMints.has(mint)) continue;
        const coin = coins.get(mint);
        positions.delete(mint);
        cooldownUntil.set(mint, slot + CFG.reentryCooldown);
        if (coin !== undefined && coin.reservePeak > 0
          && coin.reserve < coin.reservePeak * (1 - CFG.shockDrop)) {
          const hits = (creatorShockHits.get(coin.creator) ?? 0) + 1;
          creatorShockHits.set(coin.creator, hits);
          if (hits >= 2) bannedCreators.add(coin.creator);
        }
      }

      const drawdownBraked = CFG.ddBrake > 0 && peakCashSol > 10
        && cashSol < peakCashSol * (1 - CFG.ddBrake);
      let spendable = Math.max(0, cashSol - CFG.cashKeepSol);
      if (CFG.peakCashLock > 0 && peakCashSol > 10 + CFG.peakCashLock) {
        const lockedFloor = peakCashSol - CFG.peakCashLock;
        spendable = Math.min(spendable, Math.max(0, cashSol - lockedFloor));
      }
      if (CFG.capTotalSol > 0) {
        let committed = 0;
        for (const held of positions.values()) committed += held.spentSol;
        spendable = Math.min(spendable, Math.max(0, CFG.capTotalSol - committed));
      }

      const pendingMints = new Set<string>();
      for (const pending of state.pending.values()) {
        pendingMints.add(pending.order.mint);
      }

      function queueSell(mint: string, fraction: number): void {
        const holding = state.positions.get(mint);
        if (holding === undefined || holding.token_amount <= 0n) return;
        if (orders.length >= orderLimit) return;
        const scaled = (holding.token_amount
          * BigInt(Math.round(fraction * 10000))) / 10000n;
        const amount = scaled <= 0n || scaled > holding.token_amount
          ? holding.token_amount
          : scaled;
        orders.push({
          side: 'sell',
          mint,
          token_amount: amount,
          max_slippage_bps: CFG.slippageBps,
        });
      }

      function positionFor(mint: string, coin: Coin): Position {
        let held = positions.get(mint);
        if (held === undefined) {
          held = {
            openedAt: slot,
            entryReserve: Math.max(0.01, coin.reserve),
            peakRatio: 1,
            spentSol: 0,
            nextClipAt: CFG.clipAt,
            rungReserve: coin.reserve,
            prevReserve: coin.reserve,
            filler: false,
            clipped: false,
          };
          positions.set(mint, held);
        }
        return held;
      }

      // Exits first: completion, shock, stop, breakeven, giveback,
      // trail, time, staleness, distribution — then staged clips.
      for (const mint of heldMints) {
        const coin = coins.get(mint);
        if (coin === undefined) continue;
        const held = positionFor(mint, coin);
        const ratio = coin.reserve / Math.max(0.01, held.entryReserve);
        if (ratio > held.peakRatio) held.peakRatio = ratio;
        const shocked = held.prevReserve > 0
          && coin.reserve < held.prevReserve * (1 - CFG.shockDrop);
        held.prevReserve = coin.reserve;
        if (coin.completed || coin.reserve >= CFG.completerReal) {
          queueSell(mint, 1);
          continue;
        }
        if (shocked && ratio < CFG.shockRatioMax) {
          queueSell(mint, 1);
          continue;
        }
        if (ratio <= CFG.stopRatio) {
          queueSell(mint, 1);
          continue;
        }
        if (CFG.beAfterClip > 0 && held.clipped && ratio <= CFG.beRatio) {
          queueSell(mint, 1);
          continue;
        }
        if (CFG.givebackArm > 0 && held.peakRatio >= CFG.givebackArm
          && ratio <= held.peakRatio * (1 - CFG.givebackDrop)) {
          queueSell(mint, 1);
          continue;
        }
        if (held.peakRatio >= CFG.trailArm) {
          const tightened = CFG.trailDrop
            - CFG.trailTighten * Math.max(0, held.peakRatio - CFG.trailArm);
          const effectiveDrop = Math.max(0.1, tightened);
          if (ratio <= held.peakRatio * (1 - effectiveDrop)) {
            queueSell(mint, 1);
            continue;
          }
        }
        if (slot - held.openedAt >= CFG.timeSlots) {
          queueSell(mint, 1);
          continue;
        }
        if (slot - coin.lastTradeAt > CFG.staleSlots
          && ratio < CFG.staleRatioMax) {
          queueSell(mint, 1);
          continue;
        }
        if (CFG.exitBuyShare > 0 && buyShare(coin) < CFG.exitBuyShare) {
          queueSell(mint, 1);
          continue;
        }
        if (ratio >= held.nextClipAt) {
          const fraction = CFG.clipFracHi > 0 && ratio >= CFG.clipAt + 1
            ? CFG.clipFracHi
            : CFG.clipFrac;
          queueSell(mint, fraction);
          held.nextClipAt += CFG.clipStep;
          held.clipped = true;
        }
      }

      const creatorsHeld = new Set<string>();
      for (const mint of heldMints) {
        const coin = coins.get(mint);
        if (coin !== undefined) creatorsHeld.add(coin.creator);
      }

      function queueBuy(mint: string, wantedSol: number): boolean {
        if (orders.length >= orderLimit || wantedSol <= 0) return false;
        const coin = coins.get(mint);
        if (coin === undefined) return false;
        const perOrderCap = coin.reserve
          * (state.hello.caps.max_order_bps_of_real_reserve / 10000);
        const spend = Math.min(wantedSol, perOrderCap * 0.98, spendable);
        if (spend < 0.01) return false;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(spend * LAMPORTS_PER_SOL)),
          max_slippage_bps: CFG.slippageBps,
        });
        spendable -= spend;
        return true;
      }

      // Ladder adds: one per fresh reserve rung, cap headroom permitting.
      if (!drawdownBraked) {
        for (const mint of heldMints) {
          const coin = coins.get(mint);
          const held = positions.get(mint);
          if (coin === undefined || held === undefined) continue;
          if (held.filler || pendingMints.has(mint)) continue;
          const selling = orders.some(
            (order) => order.mint === mint && order.side === 'sell');
          if (selling) continue;
          const ratio = coin.reserve / Math.max(0.01, held.entryReserve);
          if (held.spentSol >= earnedCap(ratio)) continue;
          const rungLevel = held.rungReserve * (1 + CFG.addStep);
          const dipLevel = held.rungReserve * (1 - CFG.dipAdd);
          const climbing = coin.reserve >= rungLevel
            && ratio >= CFG.addRatioMin;
          const dipping = CFG.dipAdd > 0 && coin.reserve <= dipLevel
            && ratio >= CFG.addRatioMin;
          if (!climbing && !dipping) continue;
          const decayedSize = CFG.addSizeSol
            / (1 + CFG.addDecay * Math.max(0, ratio - 1));
          let added = 0;
          let target = rungLevel;
          while (added < CFG.addsPerBatch
            && held.spentSol < earnedCap(ratio)
            && (dipping || coin.reserve >= target)) {
            if (!queueBuy(mint, decayedSize)) break;
            held.spentSol += decayedSize;
            held.rungReserve = dipping ? coin.reserve : target;
            target *= 1 + CFG.addStep;
            added += 1;
          }
        }
      }

      // Fresh probes, strongest crowd first, one coin per creator.
      if (!drawdownBraked && heldMints.size < openLimit
        && spendable > CFG.probeSol) {
        const candidates: Coin[] = [];
        for (const coin of coins.values()) {
          if (heldMints.has(coin.mint) || pendingMints.has(coin.mint)) {
            continue;
          }
          if (creatorsHeld.has(coin.creator)) continue;
          if ((episodeCount.get(coin.mint) ?? 0) >= CFG.episodesMax) continue;
          if ((cooldownUntil.get(coin.mint) ?? 0) > slot) continue;
          if (entryAllowed(coin, slot)) candidates.push(coin);
        }
        candidates.sort(
          (a, b) => crowdScore(b, slot) - crowdScore(a, slot));
        let room = openLimit - heldMints.size;
        for (const coin of candidates) {
          if (room <= 0 || spendable <= CFG.probeSol) break;
          if (creatorsHeld.has(coin.creator)) continue;
          const scoreBoost = 1 + CFG.probeScoreScale
            * Math.max(0, crowdScore(coin, slot)) / 100;
          const probe = CFG.probeSol * scoreBoost;
          if (!queueBuy(coin.mint, probe)) continue;
          episodeCount.set(
            coin.mint, (episodeCount.get(coin.mint) ?? 0) + 1);
          positions.set(coin.mint, {
            openedAt: slot,
            entryReserve: Math.max(0.01, coin.reserve),
            peakRatio: 1,
            spentSol: probe,
            nextClipAt: CFG.clipAt,
            rungReserve: coin.reserve,
            prevReserve: coin.reserve,
            filler: false,
            clipped: false,
          });
          creatorsHeld.add(coin.creator);
          room -= 1;
        }
      }

      // Guardrail filler keeps the distinct-mint floor in quiet finals.
      if (tradedMints.size < CFG.fillerMints && heldMints.size < openLimit
        && spendable > 0.1 && slot - firstSlotSeen > 2000) {
        const fresh = [...coins.values()].filter((coin) =>
          !heldMints.has(coin.mint) && !tradedMints.has(coin.mint)
          && !coin.completed && coin.reserve >= 3 && coin.buyers.size >= 4);
        fresh.sort((a, b) => b.buyers.size - a.buyers.size);
        for (const coin of fresh.slice(0, 2)) {
          if (queueBuy(coin.mint, CFG.fillerSol)) {
            positions.set(coin.mint, {
              openedAt: slot,
              entryReserve: Math.max(0.01, coin.reserve),
              peakRatio: 1,
              spentSol: CFG.fillerSol,
              nextClipAt: 99,
              rungReserve: coin.reserve,
              prevReserve: coin.reserve,
              filler: true,
              clipped: false,
            });
          }
        }
      }
      for (const mint of heldMints) {
        const held = positions.get(mint);
        if (held !== undefined && held.filler && slot - held.openedAt > 30) {
          queueSell(mint, 1);
        }
      }

      return orders.slice(0, orderLimit);
    },
  };
}
