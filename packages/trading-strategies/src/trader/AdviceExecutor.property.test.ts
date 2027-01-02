import Big from 'big.js';
import * as fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {OrderSide, OrderType, TradingPair} from '@typedtrader/exchange';
import type {FeeRate, TradingRules} from '@typedtrader/exchange';
import {AdviceExecutor} from './AdviceExecutor.js';
import {AllAvailableAmount} from './TradingSessionTypes.js';
import type {OrderAdvice} from './TradingSessionTypes.js';

const pair = new TradingPair('BTC', 'USD');

const feeRates: FeeRate = {[OrderType.LIMIT]: new Big('0.0015'), [OrderType.MARKET]: new Big('0.0025')};

const decimal = (min: number, max: number, places: number) =>
  fc.integer({max, min}).map(units => new Big(units).div(10 ** places));

const rules = fc
  .record({
    base_increment: fc.constantFrom('1', '0.01', '0.000001'),
    counter_increment: fc.constantFrom('0.01', '0.05', '0.0001'),
  })
  .map((increments): TradingRules => ({
    ...increments,
    base_max_size: '1000000',
    base_min_size: increments.base_increment,
    counter_min_size: '1',
    pair,
  }));

const balances = fc.record({base: decimal(0, 10_000_000, 7), counter: decimal(0, 10_000_000, 3)});
const explicit = decimal(1, 20_000_000, 6);
const amount = fc.oneof(explicit, fc.constant(AllAvailableAmount));
const price = decimal(1, 5_000_000, 4);

/** Leaves out the sale of a cash amount, whose number of units only the venue knows. */
const advice: fc.Arbitrary<OrderAdvice> = fc.oneof(
  fc.record({
    amount,
    amountIn: fc.constant('base' as const),
    price,
    side: fc.constantFrom(OrderSide.BUY, OrderSide.SELL),
    type: fc.constant(OrderType.LIMIT),
  }),
  fc.record({
    amount,
    amountIn: fc.constant('base' as const),
    side: fc.constant(OrderSide.SELL),
    stopPrice: price,
    type: fc.constant(OrderType.STOP),
  }),
  fc.record({
    amount,
    amountIn: fc.constant('base' as const),
    side: fc.constant(OrderSide.SELL),
    type: fc.constant(OrderType.MARKET),
  }),
  fc.record({
    amount,
    amountIn: fc.constant('counter' as const),
    side: fc.constant(OrderSide.BUY),
    type: fc.constant(OrderType.MARKET),
  })
);

type SentOrder = {price?: string; side: OrderSide; size: string; sizeInCounter: boolean; stopPrice?: string};

/** An executor whose broker accepts everything, so that only the executor's own limits protect the account. */
function createExecutor(tradingRules: TradingRules) {
  const sent: SentOrder[] = [];
  const executor = new AdviceExecutor({
    broker: {
      placeLimitOrder: async (_pair, order) => {
        sent.push({...order, sizeInCounter: false});
        return {...order, id: '1', pair, type: OrderType.LIMIT};
      },
      placeMarketOrder: async (_pair, order) => {
        sent.push(order);
        return {...order, id: '1', pair, type: OrderType.MARKET};
      },
      placeStopOrder: async (_pair, order) => {
        sent.push({...order, sizeInCounter: false});
        return {...order, id: '1', pair, type: OrderType.STOP};
      },
    },
    feeRates,
    pair,
    tradingRules,
  });

  return {executor, sent};
}

/** A fixed seed keeps CI reproducible: a red run points to a code change, never to an unlucky draw. */
const OPTIONS = {numRuns: 1_000, seed: 42};

describe('AdviceExecutor with random advice', () => {
  it('never sells more than is held and never spends more cash than there is', async () => {
    await fc.assert(
      fc.asyncProperty(rules, balances, advice, async (tradingRules, available, wanted) => {
        const {executor, sent} = createExecutor(tradingRules);

        await executor.execute(wanted, available);

        for (const order of sent) {
          if (order.side === OrderSide.SELL) {
            expect(new Big(order.size).lte(available.base), 'sells what is held').toBe(true);
          } else if (order.sizeInCounter) {
            expect(new Big(order.size).lte(available.counter), 'spends what is there').toBe(true);
          } else if (wanted.amount === AllAvailableAmount) {
            const cost = new Big(order.size).mul(order.price ?? 0);
            const withFee = cost.plus(cost.mul(feeRates[OrderType.LIMIT]));

            expect(withFee.lte(available.counter), 'leaves enough cash for the fee').toBe(true);
          }
        }
      }),
      OPTIONS
    );
  });

  it('only sends sizes and prices the venue accepts', async () => {
    await fc.assert(
      fc.asyncProperty(rules, balances, advice, async (tradingRules, available, wanted) => {
        const {executor, sent} = createExecutor(tradingRules);

        const {status} = await executor.execute(wanted, available);

        expect(sent, 'an order is either sent once or reported as skipped').toHaveLength(status === 'PLACED' ? 1 : 0);

        for (const order of sent) {
          const increment = order.sizeInCounter ? tradingRules.counter_increment : tradingRules.base_increment;
          const minimum = order.sizeInCounter ? tradingRules.counter_min_size : tradingRules.base_min_size;
          const named = order.price ?? order.stopPrice;

          expect(new Big(order.size).mod(increment).toFixed(), 'a multiple of the increment').toBe('0');
          expect(new Big(order.size).gte(minimum), 'at least the minimum size').toBe(true);

          if (named !== undefined) {
            expect(new Big(named).gt(0), 'a price above zero').toBe(true);
            expect(new Big(named).mod(tradingRules.counter_increment).toFixed(), 'a price on the tick').toBe('0');
          }
        }
      }),
      OPTIONS
    );
  });

  it('reserves as much cash as the order it sends can cost', async () => {
    await fc.assert(
      fc.asyncProperty(rules, balances, advice, async (tradingRules, available, wanted) => {
        const {executor, sent} = createExecutor(tradingRules);
        const reserved = executor.counterNeeded(wanted, available);

        await executor.execute(wanted, available);

        for (const order of sent.filter(({side}) => side === OrderSide.BUY)) {
          const cost = order.sizeInCounter
            ? new Big(order.size)
            : new Big(order.size).mul(order.price ?? 0).mul(feeRates[OrderType.LIMIT].plus(1));

          expect(reserved.gte(cost), `"${reserved.toFixed()}" covers "${cost.toFixed()}"`).toBe(true);
        }
      }),
      OPTIONS
    );
  });
});
