export function validateStore(namespace: string, maxEntries: number): void {
  if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/u.test(namespace)) {
    throw new Error("state namespace is invalid");
  }
  if (!Number.isInteger(maxEntries) || maxEntries < 1) {
    throw new Error("state store maxEntries must be a positive integer");
  }
}

export function requireKey(key: string): void {
  if (!key || key.length > 500) throw new Error("state key is invalid");
}

export function encodeValue(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("state value must be JSON-compatible");
  return encoded;
}

export function decodeValue<T>(raw: string, database: string, namespace: string, key: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new Error(`Crabhelm state row is invalid JSON (${database}:${namespace}:${key})`, { cause: error });
  }
}
