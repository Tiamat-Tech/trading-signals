import Big from 'big.js';
import * as fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {type Candle, type FeeRate, type Fill, OrderSide, OrderType, type TradingRules} from './Broker.js';
import {BrokerMock} from './BrokerMock.js';
import {TradingPair} from './TradingPair.js';

const pair = new TradingPair('BTC', 'USD');

const RULES = {
  base_increment: '0.001',
  base_max_size: '1000000',
  base_min_size: '0.01',
  counter_increment: '0.01',
  counter_min_size: '1',
};

const FEES: FeeRate = {[OrderType.LIMIT]: new Big('0.0015'), [OrderType.MARKET]: new Big('0.0025')};

class RandomMarketBroker extends BrokerMock {
  constructor(start: {base: Big; counter: Big}, slippageRate: Big) {
    super({
      balances: new Map([
        ['BTC', {available: start.base, hold: new Big(0)}],
        ['USD', {available: start.counter, hold: new Big(0)}],
      ]),
      slippage: {rate: slippageRate},
    });
    this.setCachedFeeRates(FEES);
  }

  async getFeeRates() {
    return FEES;
  }

  async getTradingRules(): Promise<TradingRules> {
    return {...RULES, pair};
  }

  getName() {
    return 'RandomMarketBroker';
  }

  getSmallestInterval() {
    return 60_000;
  }
}

/** A decimal with a fixed number of places, which is how prices and sizes reach a broker. */
const decimal = (min: number, max: number, places: number) =>
  fc.integer({max: max * 10 ** places, min: min * 10 ** places}).map(units => new Big(units).div(10 ** places));

const price = decimal(1, 200, 2);
const size = decimal(0, 20, 4);
const side = fc.constantFrom(OrderSide.BUY, OrderSide.SELL);

const candle = fc.tuple(price, price, price, price).map(([open, close, one, other]): Candle => {
  const sorted = [open, close, one, other].toSorted((a, b) => a.cmp(b));

  return {
    base: 'BTC',
    close: close.toFixed(),
    counter: 'USD',
    high: sorted[3]?.toFixed() ?? '',
    low: sorted[0]?.toFixed() ?? '',
    open: open.toFixed(),
    openTimeInISO: '2025-01-01T00:00:00.000Z',
    openTimeInMillis: 1735689600000,
    sizeInMillis: 60_000,
    volume: '100',
  };
});

const step = fc.oneof(
  {arbitrary: fc.record({candle, kind: fc.constant('candle')}), weight: 3},
  {arbitrary: fc.record({kind: fc.constant('limit'), price, side, size}), weight: 2},
  {arbitrary: fc.record({kind: fc.constant('market'), side, size}), weight: 2},
  {arbitrary: fc.record({kind: fc.constant('notional'), spend: fc.option(decimal(0, 2_000, 2))}), weight: 2},
  {arbitrary: fc.record({kind: fc.constant('stop'), size, stopPrice: price}), weight: 2},
  {arbitrary: fc.record({kind: fc.constant('cancel'), position: fc.nat()}), weight: 1}
);

type Step = typeof step extends fc.Arbitrary<infer Value> ? Value : never;

/** Everything the account owns of a currency, whether it is free or reserved for an order. */
async function holdings(broker: BrokerMock) {
  const balances = await broker.listBalances();
  const of = (currency: string) => {
    const balance = balances.find(entry => entry.currency === currency);

    return {available: new Big(balance?.available ?? 0), hold: new Big(balance?.hold ?? 0)};
  };

  return {base: of('BTC'), counter: of('USD')};
}

async function placeOrCancel(broker: BrokerMock, next: Exclude<Step, {candle: Candle}>) {
  if ('position' in next) {
    const open = broker.getPendingOrders();
    const order = open[next.position % Math.max(open.length, 1)];

    return order && broker.cancelOrderById(pair, order.id);
  }

  if ('spend' in next) {
    // No amount stands for everything that is left, the order most likely to overspend by a rounding error
    const spend = next.spend ?? (await holdings(broker)).counter.available;

    return broker.placeMarketOrder(pair, {side: OrderSide.BUY, size: spend.toFixed(), sizeInCounter: true});
  }

  if ('stopPrice' in next) {
    return broker.placeStopOrder(pair, {
      side: OrderSide.SELL,
      size: next.size.toFixed(),
      stopPrice: next.stopPrice.toFixed(),
    });
  }

  if ('price' in next) {
    return broker.placeLimitOrder(pair, {price: next.price.toFixed(), side: next.side, size: next.size.toFixed()});
  }

  return broker.placeMarketOrder(pair, {side: next.side, size: next.size.toFixed(), sizeInCounter: false});
}

/** Plays the steps and hands every intermediate state to the check. */
async function play(
  broker: BrokerMock,
  steps: readonly Step[],
  check: (fills: readonly Fill[], candle: Candle | undefined) => Promise<void> | void
) {
  for (const next of steps) {
    if ('candle' in next) {
      await check(broker.processCandle(next.candle), next.candle);
      continue;
    }

    // Random orders are often too large or too small. Refusing one is fine, as long as it changes nothing.
    const before = await holdings(broker);
    const refused = await placeOrCancel(broker, next).then(
      () => false,
      () => true
    );

    if (refused) {
      expect(await holdings(broker), 'a refused order leaves the balances alone').toEqual(before);
    }

    await check([], undefined);
  }
}

const account = fc.record({
  base: decimal(0, 20, 3),
  counter: decimal(0, 5_000, 2),
  slippage: fc.constantFrom('0', '0.01').map(rate => new Big(rate)),
  steps: fc.array(step, {maxLength: 40, minLength: 1}),
});

/** A fixed seed keeps CI reproducible: a red run points to a code change, never to an unlucky draw. */
const OPTIONS = {numRuns: 300, seed: 42};

describe('BrokerMock with random orders and candles', () => {
  it('never spends cash or sells units the account does not have', async () => {
    await fc.assert(
      fc.asyncProperty(account, async ({base, counter, slippage, steps}) => {
        const broker = new RandomMarketBroker({base, counter}, slippage);

        await play(broker, steps, async () => {
          const held = await holdings(broker);

          for (const amount of [held.base.available, held.base.hold, held.counter.available, held.counter.hold]) {
            expect(amount.gte(0), `no balance goes below zero, got "${amount.toFixed()}"`).toBe(true);
          }
        });
      }),
      OPTIONS
    );
  });

  it('moves exactly what was traded and releases every reservation in the end', async () => {
    await fc.assert(
      fc.asyncProperty(account, async ({base, counter, slippage, steps}) => {
        const broker = new RandomMarketBroker({base, counter}, slippage);
        let expectedBase = base;
        let expectedCounter = counter;

        await play(broker, steps, async fills => {
          for (const fill of fills) {
            const direction = fill.side === OrderSide.BUY ? 1 : -1;
            expectedBase = expectedBase.plus(new Big(fill.size).mul(direction));
            expectedCounter = expectedCounter.minus(new Big(fill.size).mul(fill.price).mul(direction)).minus(fill.fee);
          }

          const held = await holdings(broker);

          expect(held.base.available.plus(held.base.hold).toFixed()).toBe(expectedBase.toFixed());
          expect(held.counter.available.plus(held.counter.hold).toFixed()).toBe(expectedCounter.toFixed());
        });

        await broker.cancelOpenOrders(pair);
        const held = await holdings(broker);

        expect(held.base.hold.toFixed(), 'nothing stays reserved without an order').toBe('0');
        expect(held.counter.hold.toFixed(), 'nothing stays reserved without an order').toBe('0');
      }),
      OPTIONS
    );
  });

  it('fills within the candle, at the limit or better, and in sizes the venue accepts', async () => {
    await fc.assert(
      fc.asyncProperty(account, async ({base, counter, slippage, steps}) => {
        const broker = new RandomMarketBroker({base, counter}, slippage);
        let open = broker.getPendingOrders();

        await play(broker, steps, (fills, candle) => {
          for (const fill of fills) {
            const order = open.find(entry => entry.id === fill.order_id);
            const filledAt = new Big(fill.price);

            expect(candle && filledAt.gte(candle.low) && filledAt.lte(candle.high), 'a price that was traded').toBe(
              true
            );

            if (order?.type === OrderType.LIMIT) {
              const isGoodEnough = fill.side === OrderSide.BUY ? filledAt.lte(order.price) : filledAt.gte(order.price);

              expect(isGoodEnough, 'a limit order never fills at a worse price').toBe(true);
            }

            if (order?.type !== OrderType.MARKET || !order.sizeInCounter) {
              expect(new Big(fill.size).mod(RULES.base_increment).toFixed(), 'a multiple of the increment').toBe('0');
              expect(new Big(fill.size).gte(RULES.base_min_size), 'at least the minimum size').toBe(true);
              expect(order && new Big(fill.size).lte(order.size), 'never more than ordered').toBe(true);
            }
          }

          open = broker.getPendingOrders();
        });
      }),
      OPTIONS
    );
  });
});
