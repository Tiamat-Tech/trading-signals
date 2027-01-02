import Big from 'big.js';
import * as fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {z} from 'zod';
import {getFilledBaseAmount, ONE_MINUTE_IN_MS, OrderPosition, OrderSide, TradingPair} from '@typedtrader/exchange';
import type {Candle, Fill} from '@typedtrader/exchange';
import {MarketType} from '../strategy/MarketType.js';
import {atrTrailStop, percentTrailStop, trailStop} from '../util/trailStop.js';
import {defineStrategy} from './defineStrategy.js';
import {afterFill, emptyLedger, resizedToOwned, type Ledger} from './ledger.js';
import {ratchetedBestPrice} from './position.js';
import {backtest, WEEK_LONG_TIMEOUT} from './testing.js';

const pair = new TradingPair('BTC', 'USDT');
const MINIMUM = new Big('0.01');

const decimal = (min: number, max: number, places: number) =>
  fc.integer({max, min}).map(units => new Big(units).div(10 ** places));

const price = decimal(100, 100_000, 2);

/** What a sale or a change from outside does to the position, as a share of what is held. */
const share = fc.integer({max: 100, min: 1});

const step = fc.oneof(
  {arbitrary: fc.record({feeInUnits: fc.boolean(), price, size: decimal(1, 1_000, 2)}), weight: 2},
  {arbitrary: fc.record({price, share}), weight: 2},
  {arbitrary: fc.record({ownedPct: fc.integer({max: 300, min: 1}), price}), weight: 1}
);

function fillOf(side: OrderSide, size: Big, at: Big, feeInUnits = false): Fill {
  return {
    created_at: '2025-01-01T00:00:00.000Z',
    fee: (feeInUnits ? size : size.mul(at)).mul('0.0025').toFixed(),
    feeAsset: feeInUnits ? pair.base : pair.counter,
    order_id: '1',
    pair,
    position: OrderPosition.LONG,
    price: at.toFixed(),
    side,
    size: size.toFixed(),
  };
}

const entryPriceOf = (ledger: Ledger) => new Big(ledger.costBasis).div(ledger.size);

/** Big divides to twenty decimals, so an average is only as exact as that. */
const ROUNDING = new Big('1e-12');

/** A fixed seed keeps CI reproducible: a red run points to a code change, never to an unlucky draw. */
const OPTIONS = {numRuns: 500, seed: 42};

describe('a tracked position with random fills', () => {
  it('holds what was bought less what was sold, at a price that was paid', () => {
    return fc.assert(
      fc.property(fc.array(step, {maxLength: 30, minLength: 1}), steps => {
        let ledger = emptyLedger();
        let held = new Big(0);
        let paid: Big[] = [];

        for (const next of steps) {
          const before = ledger;

          if ('size' in next) {
            const fill = fillOf(OrderSide.BUY, next.size, next.price, next.feeInUnits);
            ledger = {...ledger, ...afterFill(ledger, fill, MINIMUM)};
            held = held.plus(getFilledBaseAmount(fill));
            paid.push(next.price);
          } else if (held.eq(0)) {
            continue;
          } else if ('share' in next) {
            const sold = held.mul(next.share).div(100);
            ledger = {...ledger, ...afterFill(ledger, fillOf(OrderSide.SELL, sold, next.price), MINIMUM)};
            held = held.minus(sold);

            if (held.lt(MINIMUM)) {
              held = new Big(0);
              paid = [];
              expect(ledger.exits, 'selling everything counts as an exit').toBe(before.exits + 1);
              expect(ledger.lastExitPrice, 'the exit keeps the price it got').toBe(next.price.toFixed());
            } else {
              const drift = entryPriceOf(ledger).minus(entryPriceOf(before)).abs();
              expect(drift.lte(ROUNDING), 'a partial sale keeps the entry price').toBe(true);
            }
          } else {
            held = held.mul(next.ownedPct).div(100);
            ledger = {...ledger, ...resizedToOwned(ledger, held, next.price)};

            if (next.ownedPct <= 100) {
              const drift = entryPriceOf(ledger).minus(entryPriceOf(before)).abs();
              expect(drift.lte(ROUNDING), 'a reduced holding keeps the entry price').toBe(true);
            }

            paid.push(next.price);
          }

          expect(new Big(ledger.size).toFixed()).toBe(held.toFixed());

          if (held.eq(0)) {
            expect(ledger.costBasis, 'nothing held costs nothing').toBe('0');
            continue;
          }

          const sorted = paid.toSorted((a, b) => a.cmp(b));
          const entryPrice = entryPriceOf(ledger);

          expect(entryPrice.gte((sorted[0] ?? entryPrice).minus(ROUNDING)), 'not below the cheapest buy').toBe(true);
          expect(entryPrice.lte((sorted.at(-1) ?? entryPrice).plus(ROUNDING)), 'not above the dearest buy').toBe(true);
        }
      }),
      OPTIONS
    );
  });
});

describe('a trailing stop with random prices', () => {
  const highs = fc.array(price, {maxLength: 30, minLength: 1});

  it('never moves down and never reaches the peak it trails', () => {
    return fc.assert(
      fc.property(price, highs, decimal(1, 9_900, 2), decimal(1, 1_000, 2), (entry, prices, trailDownPct, atr) => {
        let bestPrice = entry.toFixed();
        let stop = trailStop({atr, atrMultiple: 2, peak: bestPrice, trailDownPct});

        for (const high of prices) {
          bestPrice = ratchetedBestPrice(bestPrice, {high}) ?? bestPrice;
          const next = trailStop({atr, atrMultiple: 2, peak: bestPrice, trailDownPct});

          expect(next.gte(stop), 'the stop only tightens').toBe(true);
          expect(next.lte(percentTrailStop(bestPrice, trailDownPct)), 'not tighter than the percentage').toBe(true);
          expect(next.lte(atrTrailStop(bestPrice, atr, 2)), 'not tighter than the volatility').toBe(true);
          expect(next.lt(bestPrice), 'the stop leaves room below the peak').toBe(true);
          expect(new Big(bestPrice).gte(high), 'the peak is the highest price seen').toBe(true);
          stop = next;
        }
      }),
      OPTIONS
    );
  });

  it('lets the peak move only by a full step', () => {
    return fc.assert(
      fc.property(price, highs, decimal(1, 1_000, 2), (entry, prices, stepPct) => {
        let bestPrice = entry;

        for (const high of prices) {
          const next = ratchetedBestPrice(bestPrice.toFixed(), {high}, stepPct.toFixed());

          if (next !== null) {
            expect(new Big(next).gte(bestPrice.mul(stepPct.div(100).plus(1))), 'a move worth following').toBe(true);
            bestPrice = new Big(next);
          }
        }
      }),
      OPTIONS
    );
  });
});

/** Buys for a part of the cash, then sells in parts or completely once the price has moved enough. */
const RandomTrader = defineStrategy(
  z.object({movePct: z.number(), sellQuantity: z.string().nullable(), spend: z.string()})
)({
  long: {
    close: {
      because: 'The price moved',
      quantity: ({config}) => config.sellQuantity ?? 'all',
      when: ({config, position}) => position !== null && position.unrealizedPct.abs().gte(config.movePct),
    },
    open: {because: 'Flat', spend: ({config}) => config.spend, when: 'always'},
  },
  markets: [MarketType.BENCHMARK],
  name: 'random-trader',
});

const candles = fc.array(fc.tuple(price, price), {maxLength: 25, minLength: 2}).map(bars =>
  bars.map(([open, close], index): Candle => ({
    base: pair.base,
    close: close.toFixed(),
    counter: pair.counter,
    high: (open.gt(close) ? open : close).toFixed(),
    low: (open.lt(close) ? open : close).toFixed(),
    open: open.toFixed(),
    openTimeInISO: new Date(index * ONE_MINUTE_IN_MS).toISOString(),
    openTimeInMillis: index * ONE_MINUTE_IN_MS,
    sizeInMillis: ONE_MINUTE_IN_MS,
    volume: '1',
  }))
);

const settings = fc.record({
  movePct: fc.integer({max: 50, min: 0}),
  sellQuantity: fc.option(decimal(1, 500, 2).map(quantity => quantity.toFixed())),
  spend: decimal(1_000, 200_000, 2).map(spend => spend.toFixed()),
});

/** Every run replays a whole backtest, which a CI runner needs far longer for than a laptop. */
describe('a strategy trading on random candles', {timeout: WEEK_LONG_TIMEOUT}, () => {
  it('tracks the position the account holds and never trades with money it does not have', () => {
    return fc.assert(
      fc.asyncProperty(candles, settings, async (bars, config) => {
        const strategy = new RandomTrader(config);
        const result = await backtest(strategy, bars, {baseBalance: '0', counterBalance: '1000'});
        let base = new Big(0);
        let counter = new Big(1_000);

        for (const trade of result.trades) {
          const direction = trade.side === OrderSide.BUY ? 1 : -1;
          base = base.plus(trade.size.mul(direction));
          counter = counter.minus(trade.size.mul(trade.price).mul(direction)).minus(trade.fee);

          expect(base.gte(0), 'sells only what it bought').toBe(true);
          expect(counter.gte(0), 'buys only with cash it has').toBe(true);
        }

        expect(result.finalBaseBalance.toFixed()).toBe(base.toFixed());
        expect(result.finalCounterBalance.toFixed()).toBe(counter.toFixed());
        expect(result.failures, 'no decision failed').toEqual([]);

        // What is too small to sell again is written off, so the two may differ by less than an order
        const untracked = result.finalBaseBalance.minus(strategy.ledger.size).abs();
        expect(untracked.lt('0.0001'), `"${untracked.toFixed()}" units are not tracked`).toBe(true);
      }),
      {...OPTIONS, numRuns: 100}
    );
  });
});
