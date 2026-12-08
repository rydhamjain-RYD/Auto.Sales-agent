// Tiny pub/sub used to push "something changed" to the browser over SSE.
const listeners = new Set();
export const onChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const emit = (what) => { for (const fn of listeners) { try { fn(what); } catch {} } };
