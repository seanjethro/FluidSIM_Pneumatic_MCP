/**
 * Prototype-safe dictionary & Map helpers (Level 0).
 * Eliminates Object.prototype pollution/lookup bugs for dynamic labels such as
 * "constructor", "toString", or "__proto__".
 */

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isForbiddenProtoKey(key: string): boolean {
  return FORBIDDEN_PROTO_KEYS.has(key);
}

export function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function createNullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

export function safeGet<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  if (!record || !hasOwn(record, key)) return undefined;
  return record[key];
}

export function safeSet<T>(record: Record<string, T>, key: string, value: T): boolean {
  if (isForbiddenProtoKey(key)) return false;
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return true;
}

export function toNullProtoRecord<T>(src?: Readonly<Record<string, T>>): Record<string, T> {
  const out = createNullProtoRecord<T>();
  if (!src) return out;
  for (const [k, v] of Object.entries(src)) {
    if (!isForbiddenProtoKey(k)) {
      out[k] = v;
    }
  }
  return out;
}
