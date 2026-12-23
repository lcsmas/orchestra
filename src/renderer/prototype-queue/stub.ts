// PROTOTYPE: every host call answers undefined; the queue mutations act on the in-memory store (see main.tsx).
export const overrides: Record<string, (...a: never[]) => unknown> = {};
(window as unknown as { orchestra: unknown }).orchestra = new Proxy({}, {
  get: (_t, k: string) => overrides[k] ?? ((...a: unknown[]) => (k.startsWith('on') || typeof a[0] === 'function' ? () => {} : Promise.resolve(undefined))),
});
