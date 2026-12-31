import { effect, signal, WritableSignal } from '@angular/core';

type StorageKey = 'preferences' | 'router';

/** null means no entry, undefined means even the read was denied. */
export function getStoredValue(key: StorageKey): string | null | undefined {
  try {
    return localStorage.getItem(key);
  } catch {
    // Storage may be unavailable even when an incoming plan is valid.
    return undefined;
  }
}

export function storeValue(key: StorageKey, value: string | undefined): void {
  try {
    if (!value) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch (error) {
    // A quota or permission failure must leave the in-memory state usable.
    console.warn(`Could not save ${key}`, error);
  }
}

export function storedSignal(
  key: StorageKey,
): WritableSignal<string | undefined> {
  const stored = getStoredValue(key);
  let previous = stored ?? undefined;
  const result = signal(previous);
  if (stored === undefined) return result;

  effect(() => {
    const value = result();
    if (value === previous) return;
    previous = value;
    storeValue(key, value);
  });

  return result;
}
