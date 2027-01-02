/**
 * How a handler's result is kept in a record: JSON-safe, with the values JSON can't carry
 * tagged, so that a replay hands the platform the same kind of value the handler returned.
 */
import { StreamableFile } from '@nestjs/common';
import { Readable } from 'node:stream';
import { of } from 'rxjs';
import { UnreplayableResult } from '../lib/errors/unreplayable-result.error.js';
import { decodeResult, encodeResult, unreplayableReason } from '../lib/utils/result.util.js';

/** What a store does to a record: a JSON round trip. */
const throughStore = (value: unknown) => {
  const encoded = encodeResult(value);
  return decodeResult(encoded === undefined ? undefined : JSON.parse(JSON.stringify(encoded)));
};

describe('encodeResult() and decodeResult()', () => {
  it('restores Dates, BigInts, Buffers, Maps and Sets after a JSON round trip, however deeply nested', () => {
    const value = {
      paidAt: new Date('2026-09-22T10:00:00.000Z'),
      amount: 12345678901234567890n,
      receipt: Buffer.from('pdf-bytes'),
      lines: [new Map<unknown, unknown>([['sku', new Set([1, 2])], [3n, 'three']])],
    };

    const restored = throughStore(value) as typeof value;

    expect(restored.paidAt).toBeInstanceOf(Date);
    expect(restored.paidAt.toISOString()).toBe('2026-09-22T10:00:00.000Z');
    expect(restored.amount).toBe(12345678901234567890n);
    expect(Buffer.isBuffer(restored.receipt)).toBe(true);
    expect(restored.receipt.toString()).toBe('pdf-bytes');
    expect(restored.lines[0]).toEqual(new Map<unknown, unknown>([['sku', new Set([1, 2])], [3n, 'three']]));
  });

  it('keeps an invalid Date an invalid Date, instead of throwing on toISOString()', () => {
    const restored = throughStore({ at: new Date(Number.NaN) }) as { at: Date };
    expect(restored.at).toBeInstanceOf(Date);
    expect(Number.isNaN(restored.at.getTime())).toBe(true);
  });

  it('encodes a Uint8Array view by its own bytes, not the whole underlying buffer', () => {
    const backing = Buffer.from('xxHELLOxx');
    const view = new Uint8Array(backing.buffer, backing.byteOffset + 2, 5);
    expect(Buffer.from(throughStore(view) as Uint8Array).toString()).toBe('HELLO');
  });

  it('restores a Uint8Array as a Uint8Array and a Buffer as a Buffer, which JSON writes differently', () => {
    const value = { hash: new Uint8Array([1, 2]), buf: Buffer.from([1, 2]) };
    const restored = throughStore(value) as typeof value;

    expect(Buffer.isBuffer(restored.hash)).toBe(false);
    expect(restored.hash).toBeInstanceOf(Uint8Array);
    expect(Buffer.isBuffer(restored.buf)).toBe(true);
    expect(JSON.stringify(restored)).toBe(JSON.stringify(value));
  });

  it('follows JSON.stringify for everything else', () => {
    class Money {
      constructor(readonly amount: number) {}
      get formatted() {
        return `${this.amount} EUR`;
      }
    }

    expect(
      throughStore({
        missing: undefined,
        fn: () => 1,
        sym: Symbol('s'),
        list: [undefined, () => 1, 1],
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        id: { toJSON: () => 'ord_1' },
        money: new Money(10),
      }),
    ).toEqual({ list: [null, null, 1], nan: null, inf: null, id: 'ord_1', money: { amount: 10 } });
    expect(encodeResult(undefined)).toBeUndefined();
    expect(encodeResult(() => 1)).toBeUndefined();
  });

  it("doesn't let an object that uses the tag key pass for a tagged value", () => {
    const lookalike = { __idempotencyType: 'Date', value: 'not a date' };
    const encoded = encodeResult(lookalike);

    expect(encoded).toEqual({ __idempotencyType: 'Object', value: lookalike });
    expect(throughStore(lookalike)).toEqual(lookalike);
  });

  it('keeps an own __proto__ key as a key, without changing the prototype', () => {
    const value = JSON.parse('{"__proto__": {"polluted": true}, "id": 1}');
    const restored = throughStore(value) as Record<string, unknown>;

    expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
    expect(Object.keys(restored)).toEqual(['__proto__', 'id']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses a circular result, and allows the same object twice when it is not a cycle', () => {
    const order: Record<string, unknown> = { id: 1 };
    order.self = order;
    expect(() => encodeResult(order)).toThrow(UnreplayableResult);
    expect(() => encodeResult(order)).toThrow('its result has a circular reference');

    const shared = { currency: 'EUR' };
    expect(throughStore({ a: shared, b: shared })).toEqual({ a: shared, b: shared });
  });

  it('in strict mode (GraphQL), refuses functions, promises and streams it would otherwise drop', () => {
    expect(() => encodeResult({ total: () => 10 }, { strict: true })).toThrow(
      'its result holds a function, which GraphQL calls',
    );
    expect(() => encodeResult({ total: Promise.resolve(10) }, { strict: true })).toThrow(
      'its result holds a promise or a stream, which GraphQL awaits',
    );
    expect(() => encodeResult({ file: Readable.from([]) }, { strict: true })).toThrow(UnreplayableResult);

    expect(encodeResult({ total: () => 10, id: 1 })).toEqual({ id: 1 });
    expect(encodeResult({ missing: undefined }, { strict: true })).toEqual({});
  });

  describe('getters on a class instance', () => {
    class Money {
      constructor(readonly cents: number) {}
      get formatted() {
        return `${(this.cents / 100).toFixed(2)} EUR`;
      }
      get label() {
        return 'money';
      }
      format() {
        return this.formatted;
      }
    }
    class Refund extends Money {
      override get label() {
        return 'refund';
      }
    }

    /** A strict-mode record after a store's JSON round trip. */
    const throughStrictStore = (value: unknown) =>
      decodeResult(JSON.parse(JSON.stringify(encodeResult(value, { strict: true }))));

    it('in strict mode (GraphQL), stores their values, as GraphQL reads them, however deeply nested', () => {
      const value = { total: new Money(1250), lines: [new Money(250)], refund: { of: new Refund(100) } };

      expect(throughStrictStore(value)).toEqual({
        total: { cents: 1250, formatted: '12.50 EUR', label: 'money' },
        lines: [{ cents: 250, formatted: '2.50 EUR', label: 'money' }],
        // The inherited getter is kept, and the subclass's shadows the base class's.
        refund: { of: { cents: 100, formatted: '1.00 EUR', label: 'refund' } },
      });
    });

    it('in strict mode, refuses a getter that throws or returns a promise', () => {
      class Unloaded {
        get amount(): string {
          throw new Error('not loaded');
        }
      }
      class Lazy {
        get customer() {
          return Promise.resolve({ id: 1 });
        }
      }

      expect(() => encodeResult({ receipt: new Unloaded() }, { strict: true })).toThrow(
        'its result has a getter that throws ("amount")',
      );
      expect(() => encodeResult(new Lazy(), { strict: true })).toThrow(
        'its result holds a promise or a stream, which GraphQL awaits',
      );
    });

    describe('of a class in `classes`', () => {
      const classes = new Map<string, Function>([['Money', Money]]);
      const throughClassStore = <T>(value: T, known = classes) =>
        decodeResult(
          JSON.parse(JSON.stringify(encodeResult(value, { strict: true, classes }))),
          known,
        ) as T;

      it('is restored as an instance, which keeps the values its getters had', () => {
        const { total, lines, rates, paid } = throughClassStore({
          total: new Money(1250),
          lines: [new Refund(100)],
          rates: new Map([['EUR', new Money(1)]]),
          paid: new Set([new Money(2)]),
        });

        expect(total).toBeInstanceOf(Money);
        expect(total.format()).toBe('12.50 EUR');
        expect(rates.get('EUR')).toBeInstanceOf(Money);
        expect([...paid][0]).toBeInstanceOf(Money);
        // `Refund` isn't in `classes`: the nearest parent class is, and the getter's value stays.
        expect(lines[0]).toBeInstanceOf(Money);
        expect(lines[0].label).toBe('refund');
      });

      it('is restored as an instance with the members its toJSON() returns', () => {
        class Fee extends Money {
          readonly internal = true;
          toJSON() {
            return { cents: this.cents };
          }
        }

        const fee = throughClassStore(new Fee(50));
        expect(fee.format()).toBe('0.50 EUR');
        expect(fee.internal).toBeUndefined();
      });

      it('is a plain object once the app no longer has the class', () => {
        const restored = throughClassStore(new Money(1250), new Map());
        expect(Object.getPrototypeOf(restored)).toBe(Object.prototype);
        expect(restored).toEqual({ cents: 1250, formatted: '12.50 EUR', label: 'money' });
      });

      it("doesn't take an object's own member for the tag", () => {
        const lookalike = { __idempotencyClass: 'Money' };
        const restored = throughClassStore(lookalike);
        expect(restored).not.toBeInstanceOf(Money);
        expect(restored).toEqual(lookalike);

        const tagged = Object.assign(new Money(1), { __idempotencyType: 'Date' });
        expect(throughClassStore(tagged).__idempotencyType).toBe('Date');
      });
    });

    it('otherwise leaves them out, as JSON.stringify does', () => {
      class Unloaded {
        id = 1;
        get amount(): string {
          throw new Error('not loaded');
        }
      }
      const value = { total: new Money(1250), lines: [new Refund(100)], unloaded: new Unloaded() };

      expect(throughStore(value)).toEqual(JSON.parse(JSON.stringify(value)));
      expect(throughStore(value)).toEqual({
        total: { cents: 1250 },
        lines: [{ cents: 100 }],
        unloaded: { id: 1 },
      });
    });
  });
});

describe('unreplayableReason()', () => {
  it('names what the handler returned that has no content to store', () => {
    async function* pages() {
      yield 1;
    }

    expect(unreplayableReason(new StreamableFile(Buffer.from('x')))).toBe('it returned a StreamableFile');
    expect(unreplayableReason(Readable.from([]))).toBe('it returned a stream');
    expect(unreplayableReason(pages())).toBe('it returned an async iterable');
    expect(unreplayableReason(new Response('x'))).toBe('it returned a web Response');
    expect(unreplayableReason({ data: Readable.from([]) })).toBe('it returned an object that holds a stream');
    expect(unreplayableReason({ data: pages() })).toBe('it returned an object that holds a stream');
    expect(unreplayableReason({ data: new Response('x') })).toBe('it returned an object that holds a stream');
  });

  it('accepts an object that holds something the router sends as JSON', () => {
    const at = { pipe: () => at, toJSON: () => '2026-12-17T10:00:00.000Z' };

    expect(unreplayableReason({ data: of(1) })).toBeUndefined();
    expect(unreplayableReason({ n: 1, at })).toBeUndefined();
  });

  it('accepts plain values, including null and Buffers', () => {
    for (const value of [undefined, null, 0, 'text', { id: 1 }, [1], Buffer.from('x'), new Map()]) {
      expect(unreplayableReason(value)).toBeUndefined();
    }
  });
});
