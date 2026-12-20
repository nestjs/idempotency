import { createHash } from 'node:crypto';

/**
 * A deterministic text form of a payload, only ever hashed. It is JSON, with
 * object keys sorted at every level (array order still counts), and like
 * JSON it applies `toJSON()` (Dates become ISO strings) and drops
 * `undefined`, functions and symbols. Where `JSON.stringify` would throw or
 * lose information, it has its own tokens, so no payload makes a request
 * fail and different payloads don't collide:
 * - BigInts (a GraphQL BigInt scalar) as `123n`;
 * - binary data (Buffer, typed arrays, ArrayBuffer) as the SHA-256 of its bytes;
 * - Maps and Sets by their contents (a Set's order doesn't count);
 * - streams and promises, which have no content to compare, as fixed tokens;
 * - a reference back to an enclosing object as a cycle token.
 */
export function canonicalJson(value: unknown): string {
  return write(value) ?? '';
}

/** An array, Map, Set or plain object whose children are being written. */
interface Container {
  kind: 'array' | 'map' | 'set' | 'object';
  object: Record<string, unknown>;
  /** The array itself, a Map's keys and values in turn, a Set's items, an object's sorted keys. */
  children: readonly unknown[];
  length: number;
  /** How many children were read. */
  index: number;
  /** What the children wrote. */
  parts: string[];
}

/**
 * `undefined` for what JSON leaves out of an object (and writes as `null` in an array).
 * The containers it is inside of are on a stack of its own, not on the call stack, which
 * a deeply nested payload would overflow (`JSON.parse` has no nesting limit).
 */
function write(root: unknown): string | undefined {
  const ancestors = new Set<object>();
  const first = visit(root, ancestors);
  if (typeof first !== 'object') {
    return first;
  }

  const stack = [first];
  let written: string | undefined;
  while (stack.length > 0) {
    const container = stack[stack.length - 1];
    if (container.index === container.length) {
      stack.pop();
      ancestors.delete(container.object);
      written = close(container);
      if (stack.length > 0) {
        append(stack[stack.length - 1], written);
      }
      continue;
    }

    const index = container.index++;
    if (container.kind === 'array' && !(index in container.object)) {
      // A hole writes nothing, as it does through `map()` and `join()`.
      container.parts.push('');
      continue;
    }

    const child = visit(
      container.kind === 'object'
        ? container.object[container.children[index] as string]
        : container.children[index],
      ancestors,
    );
    if (typeof child === 'object') {
      stack.push(child);
    } else {
      append(container, child);
    }
  }

  return written;
}

/** What a value writes, or the container to write child by child. */
function visit(value: unknown, ancestors: Set<object>): Container | string | undefined {
  if (isObject(value) && !isBinary(value) && typeof value.toJSON === 'function') {
    value = value.toJSON();
  }

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'number':
      return Number.isFinite(value) ? String(value) : 'null';
    case 'boolean':
      return String(value);
    case 'bigint':
      return `${value}n`;
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
  }

  if (value === null) {
    return 'null';
  }

  const object = value as Record<string, unknown>;
  if (isBinary(object)) {
    return `<bytes ${digest(object)}>`;
  }
  if (typeof object.pipe === 'function') {
    return '<stream>';
  }
  if (typeof object.then === 'function') {
    return '<promise>';
  }
  if (ancestors.has(object)) {
    return '<cycle>';
  }

  ancestors.add(object);
  let kind: Container['kind'] = 'object';
  let children: readonly unknown[];
  if (Array.isArray(object)) {
    kind = 'array';
    children = object;
  } else if (object instanceof Map) {
    kind = 'map';
    const entries: unknown[] = [];
    for (const [k, v] of object) {
      entries.push(k, v);
    }
    children = entries;
  } else if (object instanceof Set) {
    kind = 'set';
    children = [...object];
  } else {
    children = Object.keys(object).sort();
  }

  return { kind, object, children, length: children.length, index: 0, parts: [] };
}

/** Adds what a child wrote to its container. */
function append(container: Container, written: string | undefined): void {
  if (container.kind !== 'object') {
    container.parts.push(written ?? 'null');
  } else if (written !== undefined) {
    const key = container.children[container.index - 1] as string;
    container.parts.push(`${JSON.stringify(key)}:${written}`);
  }
}

/** What a container writes, once its children have. */
function close({ kind, parts }: Container): string {
  switch (kind) {
    case 'array':
      return `[${parts.join(',')}]`;
    case 'map': {
      const entries: string[] = [];
      for (let i = 0; i < parts.length; i += 2) {
        entries.push(`[${parts[i]},${parts[i + 1]}]`);
      }
      return `<map [${entries.sort().join(',')}]>`;
    }
    case 'set':
      return `<set [${parts.sort().join(',')}]>`;
    case 'object':
      return `{${parts.join(',')}}`;
  }
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null;
}

function isBinary(value: object): value is ArrayBuffer | ArrayBufferView {
  return ArrayBuffer.isView(value) || value instanceof ArrayBuffer;
}

function digest(value: ArrayBuffer | ArrayBufferView): string {
  const bytes = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : new Uint8Array(value);
  return createHash('sha256').update(bytes).digest('base64url');
}

/** SHA-256 over the parts, each prefixed with its byte length, so parts can't run into each other. */
export function sha256(...parts: string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(`${Buffer.byteLength(part)}:`).update(part);
  }
  return hash.digest('hex');
}
