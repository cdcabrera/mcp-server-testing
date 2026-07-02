import { createHash, type BinaryToTextEncoding } from 'node:crypto';

/**
 * Is an object a plain object?
 *
 * @param obj - Object, or otherwise, to check
 * @returns `true` if an object is a "plain object"
 */
const isPlainObject = (obj: unknown): obj is Record<string, unknown> => {
  if (Object.prototype.toString.call(obj) !== '[object Object]') {
    return false;
  }

  const proto = Object.getPrototypeOf(obj);
  return proto === null || proto === Object.prototype;
};

/**
 * Check if "is a Promise", "Promise like".
 *
 * @param obj - Object, or otherwise, to check
 * @returns `true` if the object is a Promise
 */
const isPromise = (obj: unknown) => /^\[object (Promise|Async|AsyncFunction)]/.test(Object.prototype.toString.call(obj));

/**
 * Generate a hash from a string
 */
const hashCode = (str: unknown, { algorithm = 'sha1', encoding = 'hex' }: { algorithm?: string; encoding?: BinaryToTextEncoding } = {}) =>
  createHash(algorithm)
    .update(String(str), 'utf8')
    .digest(encoding);

/**
 * Normalize a value for hashing with JSON.stringify
 */
const hashNormalizeValue = (value: unknown): unknown => {
  const normalizeSort = (a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0);

  if (value === null) {
    return { $null: true };
  }

  switch (typeof value) {
    case 'undefined':
      return { $undefined: true };
    case 'string':
    case 'boolean':
      return value;
    case 'number':
      if (Number.isNaN(value)) return { $number: 'NaN' };
      if (value === Infinity) return { $number: '+Infinity' };
      if (value === -Infinity) return { $number: '-Infinity' };
      if (Object.is(value, -0)) return { $number: '-0' };
      return value;
    case 'bigint':
      return { $bigint: value.toString() };
    case 'function':
      return { $function: hashCode(value.toString(), { algorithm: 'sha256' }) };
    case 'symbol':
      return { $symbol: String(value) };
  }

  if (Array.isArray(value)) {
    return value.map(hashNormalizeValue);
  }

  if (value instanceof Error) return { $error: value.toString() };
  if (value instanceof Date) return { $date: value.toISOString() };
  if (value instanceof RegExp) return { $regexp: value.toString() };

  if (value instanceof Map) {
    const entries = Array.from(value.entries())
      .map(([key, val]) => [hashNormalizeValue(key), hashNormalizeValue(val)])
      .sort(([a], [b]) => normalizeSort(JSON.stringify(a), JSON.stringify(b)));
    return { $map: entries };
  }

  if (value instanceof Set) {
    const items = Array.from(value.values())
      .map(val => hashNormalizeValue(val))
      .sort((a, b) => normalizeSort(JSON.stringify(a), JSON.stringify(b)));
    return { $set: items };
  }

  if (isPlainObject(value)) {
    const rec = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(rec)
        .sort(normalizeSort)
        .map(key => [key, hashNormalizeValue(rec[key])])
    );
  }

  return value;
};

/**
 * Generate a consistent hash from a value
 */
const generateHash = (anyValue: unknown, { isLowercase = false }: { isLowercase?: boolean } = {}): string => {
  const normalizeValue = (_key: string, value: unknown) => hashNormalizeValue(value);
  let stringify: string;

  try {
    stringify = JSON.stringify(anyValue, normalizeValue);
  } catch (error) {
    stringify = `$error:${Object.prototype.toString.call(anyValue)}:${error}`;
  }

  return hashCode(isLowercase ? stringify.toLowerCase() : stringify);
};

export const DEFAULT_MAX_BUFFER = 50 * 1024 * 1024;

/**
 * Get the maximum buffer size for process execution, configurable via MCP_MAX_BUFFER environment variable.
 */
export function getMaxBuffer(): number {
  if (process.env.MCP_MAX_BUFFER) {
    const val = parseInt(process.env.MCP_MAX_BUFFER, 10);
    if (!isNaN(val) && val > 0) {
      return val;
    }
  }
  return DEFAULT_MAX_BUFFER;
}

/**
 * Get a human-readable string for the maximum buffer size.
 */
export function getFormattedMaxBuffer(): string {
  const bytes = getMaxBuffer();
  if (bytes >= 1024 * 1024) {
    return `${Math.floor(bytes / (1024 * 1024))}MB`;
  } else if (bytes >= 1024) {
    return `${Math.floor(bytes / 1024)}KB`;
  }
  return `${bytes} bytes`;
}

/**
 * Get environment variables with expanded PATH to include common installation directories.
 */
export function getExpandedEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: `${process.env.PATH}:/usr/local/bin:/opt/homebrew/bin`
  };
}

export {
  generateHash,
  hashCode,
  hashNormalizeValue,
  isPlainObject,
  isPromise
};
