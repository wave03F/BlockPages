/** Returns every key found at any depth of a JSON value. */
export function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      keys.add(key);
      collectKeys(child, keys);
    }
  }
  return keys;
}

/** True when the JSON value exposes a password or hash field at any depth. */
export function exposesCredentials(value: unknown): boolean {
  const keys = [...collectKeys(value)].map((key) => key.toLowerCase());
  return keys.some((key) => key.includes('password') || key.includes('hash'));
}
