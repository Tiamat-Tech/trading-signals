import Big from 'big.js';
import * as fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {solveExitPrice} from './solveExitPrice.js';

const decimal = (min: number, max: number, places: number) =>
  fc.integer({max, min}).map(units => new Big(units).div(10 ** places));

/** A percentage of the notional with a minimum per order, which covers how every supported broker bills. */
const fees = fc.record({minimum: decimal(0, 500, 2), rate: decimal(0, 100, 4)});

const position = fc.record({
  entryFee: decimal(0, 500, 2),
  entryPrice: decimal(1, 50_000, 2),
  fees,
  minProfit: decimal(1, 10_000, 2),
  size: decimal(1, 1_000_000, 3),
  tick: fc.constantFrom('0.01', '0.05', '1').map(tick => new Big(tick)),
});

const feeFor = ({minimum, rate}: {minimum: Big; rate: Big}, notional: Big) => {
  const fee = notional.mul(rate);

  return fee.gt(minimum) ? fee : minimum;
};

const OPTIONS = {numRuns: 1_000, seed: 42};

describe('solveExitPrice with random positions', () => {
  it('closes a long for at least the profit asked, and not a tick higher than needed', async () => {
    await fc.assert(
      fc.asyncProperty(position, async ({entryFee, entryPrice, fees, minProfit, size, tick}) => {
        const {price} = await solveExitPrice({
          currency: 'USD',
          entryFee,
          entryPrice,
          estimateExitFee: async notional => feeFor(fees, notional),
          isShort: false,
          minProfit,
          size,
          tick,
        });
        const profitAt = (exitPrice: Big) => {
          const notional = exitPrice.mul(size);

          return notional.minus(feeFor(fees, notional)).minus(entryPrice.mul(size)).minus(entryFee);
        };

        expect(price.mod(tick).toFixed(), 'a price that can be placed').toBe('0');
        expect(profitAt(price).gte(minProfit), `"${price.toFixed()}" earns "${profitAt(price).toFixed()}"`).toBe(true);
        expect(profitAt(price.minus(tick)).lt(minProfit), 'one tick lower is not enough').toBe(true);
      }),
      OPTIONS
    );
  });

  it('closes a short for at least the profit asked, or says that no price does', async () => {
    await fc.assert(
      fc.asyncProperty(position, async ({entryFee, entryPrice, fees, minProfit, size, tick}) => {
        const profitAt = (exitPrice: Big) => {
          const notional = exitPrice.mul(size);

          return entryPrice.mul(size).minus(entryFee).minus(notional).minus(feeFor(fees, notional));
        };
        const price = await solveExitPrice({
          currency: 'USD',
          entryFee,
          entryPrice,
          estimateExitFee: async notional => feeFor(fees, notional),
          isShort: true,
          minProfit,
          size,
          tick,
        }).then(
          result => result.price,
          () => undefined
        );

        if (price === undefined) {
          expect(profitAt(tick).lt(minProfit), 'not even the lowest price earns the profit').toBe(true);
          return;
        }

        expect(price.mod(tick).toFixed(), 'a price that can be placed').toBe('0');
        expect(profitAt(price).gte(minProfit), `"${price.toFixed()}" earns "${profitAt(price).toFixed()}"`).toBe(true);
      }),
      OPTIONS
    );
  });
});
