import { StreamableFile } from '@nestjs/common';
import { UnreplayableResult } from '../errors/unreplayable-result.error.js';

/**
 * How a handler's result is kept in a record, so that a replay hands the
 * platform (the HTTP adapter, GraphQL's field resolution, a transport's
 * serializer) the same kind of value the handler returned. A GraphQL
 * `DateTime` field, for one, only serializes `Date` instances, and a string
 * in its place turns the replay into an error.
 *
 * The encoded form is JSON-safe, so any store can persist it. Values JSON
 * can't carry are tagged, as in
 * `{ "__idempotencyType": "Date", "value": "2026-09-22T10:00:00.000Z" }`:
 * Dates, BigInts, Buffers and Uint8Arrays (each restored as its own kind),
 * Maps and Sets. Everything else follows `JSON.stringify`: `toJSON()` is
 * applied, a class instance keeps its own enumerable properties (not its
 * prototype's getters and methods), and `undefined`, functions and symbols
 * are left out of objects. In strict mode, a class instance also keeps the
 * values of its prototype's getters.
 */
const TYPE = '__idempotencyType';

/** Why a result, as returned, can't be stored and replayed; `undefined` if it can. */
export function unreplayableReason(value: unknown): string | undefined {
  if (value instanceof StreamableFile) {
    return 'it returned a StreamableFile';
  }
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  const stream = streamKind(value);
  if (stream) {
    return `it returned ${stream}`;
  }
  // A stream that an interceptor wrapped (`{ data: stream }`): the router
  // sends the stream in place of the object, so the object isn't what went out.
  const proto = Object.getPrototypeOf(value);
  if ((proto === Object.prototype || proto === null) && Object.values(value).some(isStreamingBody)) {
    return 'it returned an object that holds a stream';
  }
  return undefined;
}

/**
 * What the router sends in place of a plain object that holds it, by its own
 * rule: a web `Response`, or an async iterable that isn't a thenable. Anything
 * else in the object (an Observable, a value with a `pipe()` of its own) goes
 * out as JSON, so the object can be stored.
 */
function isStreamingBody(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (Object.prototype.toString.call(value) === '[object Response]') {
    return true;
  }
  return (
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function' &&
    typeof (value as { then?: unknown }).then !== 'function'
  );
}

/** What kind of stream `value` is, if it is one. */
function streamKind(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) {
    return undefined;
  }
  // A web `Response`, whose body the router streams: as JSON, it would be `{}`.
  if (Object.prototype.toString.call(value) === '[object Response]') {
    return 'a web Response';
  }
  if (typeof (value as { pipe?: unknown }).pipe === 'function') {
    return 'a stream';
  }
  if (typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] === 'function') {
    return 'an async iterable';
  }
  return undefined;
}

/**
 * `strict` is for GraphQL, which awaits promises and calls functions it
 * finds in a result: a copy without them would replay something else, so
 * they make the result unreplayable instead of being left out. GraphQL also
 * reads a field through the prototype chain, so the values of a class
 * instance's getters are stored (each is read once, here), and a getter
 * that throws makes the result unreplayable.
 */
export function encodeResult(value: unknown, { strict = false } = {}): unknown {
  const encoded = encode(value, strict, new Set());
  return encoded === OMIT ? undefined : encoded;
}

const OMIT = Symbol('omit');

function encode(value: unknown, strict: boolean, ancestors: Set<object>): unknown {
  if (value instanceof Date) {
    return { [TYPE]: 'Date', value: Number.isNaN(value.getTime()) ? null : value.toISOString() };
  }
  if (value instanceof Uint8Array) {
    const base64 = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64');
    // A Buffer and a Uint8Array reach the platform differently (JSON: `{ type, data }` or
    // `{ "0": ... }`), so a replay must hand back the one the handler returned.
    if (Buffer.isBuffer(value)) {
      return { [TYPE]: 'Bytes', value: base64 };
    }
    return { [TYPE]: 'Bytes', view: 'Uint8Array', value: base64 };
  }
  if (isObject(value) && typeof value.toJSON === 'function') {
    value = value.toJSON();
  }

  switch (typeof value) {
    case 'bigint':
      return { [TYPE]: 'BigInt', value: value.toString() };
    case 'number':
      return Number.isFinite(value) ? value : null;
    case 'string':
    case 'boolean':
      return value;
    case 'function':
      if (strict) {
        throw new UnreplayableResult('its result holds a function, which GraphQL calls');
      }
      return OMIT;
    case 'undefined':
    case 'symbol':
      return OMIT;
  }

  if (value === null) {
    return null;
  }

  const object = value as Record<string, unknown>;
  if (strict && (typeof object.then === 'function' || unreplayableReason(object))) {
    throw new UnreplayableResult('its result holds a promise or a stream, which GraphQL awaits');
  }
  if (ancestors.has(object)) {
    throw new UnreplayableResult('its result has a circular reference');
  }

  ancestors.add(object);
  try {
    const item = (entry: unknown) => {
      const encoded = encode(entry, strict, ancestors);
      return encoded === OMIT ? null : encoded;
    };

    if (Array.isArray(object)) {
      return object.map(item);
    }
    if (object instanceof Map) {
      return { [TYPE]: 'Map', value: [...object].map(([k, v]) => [item(k), item(v)]) };
    }
    if (object instanceof Set) {
      return { [TYPE]: 'Set', value: [...object].map(item) };
    }

    const members: Record<string, unknown> = {};
    for (const key of strict ? fieldKeys(object) : Object.keys(object)) {
      const encoded = encode(strict ? read(object, key) : object[key], strict, ancestors);
      if (encoded !== OMIT) {
        assign(members, key, encoded);
      }
    }

    // An object that happens to use the tag key is wrapped, so it can't pass for a tagged value.
    return TYPE in members ? { [TYPE]: 'Object', value: members } : members;
  } finally {
    ancestors.delete(object);
  }
}

/** The inverse of `encodeResult()`. */
export function decodeResult(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeResult);
  }
  if (!isObject(value)) {
    return value;
  }

  const tagged = value as { [TYPE]?: unknown; value?: any; view?: unknown };
  switch (tagged[TYPE]) {
    case 'Date':
      return new Date(tagged.value ?? Number.NaN);
    case 'BigInt':
      return BigInt(tagged.value);
    case 'Bytes': {
      const bytes = Buffer.from(tagged.value, 'base64');
      return tagged.view === 'Uint8Array' ? new Uint8Array(bytes) : bytes;
    }
    case 'Map':
      return new Map(tagged.value.map(([k, v]: [unknown, unknown]) => [decodeResult(k), decodeResult(v)]));
    case 'Set':
      return new Set(tagged.value.map(decodeResult));
    case 'Object':
      return decodeMembers(tagged.value);
    default:
      return decodeMembers(value);
  }
}

function decodeMembers(value: Record<string, unknown>) {
  const members: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    assign(members, key, decodeResult(value[key]));
  }
  return members;
}

/** Plain assignment, except that an own `__proto__` key stays a key instead of setting the prototype. */
function assign(target: Record<string, unknown>, key: string, value: unknown) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

/**
 * The own enumerable keys, then the getters on the prototype chain below
 * `Object.prototype`, a nearer key shadowing a farther one as in a property
 * read. A plain object has its own keys only.
 */
function fieldKeys(object: object): string[] {
  const keys = Object.keys(object);
  const seen = new Set(Object.getOwnPropertyNames(object));
  for (
    let proto = Object.getPrototypeOf(object);
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (!seen.has(key) && key !== '__proto__' && Object.getOwnPropertyDescriptor(proto, key)?.get) {
        keys.push(key);
      }
      seen.add(key);
    }
  }
  return keys;
}

/** A strict-mode read, where a getter that throws makes the result unreplayable. */
function read(object: Record<string, unknown>, key: string): unknown {
  try {
    return object[key];
  } catch {
    throw new UnreplayableResult(`its result has a getter that throws ("${key}")`);
  }
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null;
}
