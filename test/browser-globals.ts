/** Replace just the browser globals a test needs, restoring even non-writable descriptors on exit. */
export function browserGlobals(document: EventTarget, timers: Record<string, unknown>) {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const restore = () => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  try {
    for (const [key, value] of Object.entries({ document, window: new EventTarget(), ...timers })) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
    return { [Symbol.dispose]: restore };
  } catch (error) {
    restore();
    throw error;
  }
}
