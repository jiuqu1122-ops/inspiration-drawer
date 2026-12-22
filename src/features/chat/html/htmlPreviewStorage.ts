// Serialized into the opaque iframe. Keep all state and dependencies inside
// this function: no storage bridge, host keys or state across navigations.
function installPreviewStorage() {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    const values = new Map<string, string>();
    let size = 0;
    const api = {
      get length() { return values.size; },
      key(index: number) { return Array.from(values.keys())[index >>> 0] ?? null; },
      getItem(key: string) { return values.get(String(key)) ?? null; },
      setItem(key: string, value: string) {
        key = String(key);
        value = String(value);
        const old = values.get(key);
        const next = size + value.length + (old === undefined ? key.length : -old.length);
        if (next > 5 * 1024 * 1024) throw new DOMException('Preview storage is full', 'QuotaExceededError');
        values.set(key, value);
        size = next;
      },
      removeItem(key: string) {
        key = String(key);
        const old = values.get(key);
        if (old !== undefined) size -= key.length + old.length;
        values.delete(key);
      },
      clear() { values.clear(); size = 0; },
    };

    // Named properties (store.theme = 'dark') and the methods share one map.
    const storage = new Proxy(Object.create(api), {
      get(target, key) {
        return typeof key === 'string' && !(key in target) ? values.get(key) : Reflect.get(target, key);
      },
      set(target, key, value) {
        if (typeof key !== 'string') return Reflect.set(target, key, value);
        api.setItem(key, value);
        return true;
      },
      deleteProperty(target, key) {
        if (typeof key !== 'string') return Reflect.deleteProperty(target, key);
        api.removeItem(key);
        return true;
      },
      has(target, key) { return key in target || (typeof key === 'string' && values.has(key)); },
      ownKeys(target) { return [...Reflect.ownKeys(target), ...values.keys()]; },
      getOwnPropertyDescriptor(target, key) {
        if (typeof key === 'string' && values.has(key)) {
          return { configurable: true, enumerable: true, writable: true, value: values.get(key) };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    // Reading the native getter itself throws SecurityError in this sandbox.
    Reflect.defineProperty(window, name, { configurable: true, enumerable: true, value: storage });
  }
}

export const HTML_PREVIEW_STORAGE_SCRIPT = '(' + installPreviewStorage.toString() + ')();';
