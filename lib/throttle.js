// FIFO admission control for outbound provider requests.
// Each provider shares one wake-up timer across its waiters.
export const THROTTLE_DEFAULTS = Object.freeze({ concurrency: 1, rpm: 30, cooldownMs: 60_000, maxCooldownMs: 900_000 });

export class ThrottleCoolingError extends Error {
  constructor(retryAfterMs) {
    super(`Provider is cooling down; retry in ${retryAfterMs} ms`);
    this.name = 'ThrottleCoolingError';
    this.code = 'THROTTLE_COOLING';
    this.retryAfterMs = retryAfterMs;
  }
}

export function createThrottle(options = {}) {
  const { cooldownMs, maxCooldownMs, windowMs = 60_000 } = { ...THROTTLE_DEFAULTS, ...options };
  if (![cooldownMs, maxCooldownMs, windowMs].every(n => Number.isFinite(n) && n >= 0) || !windowMs) {
    throw new RangeError('Invalid throttle duration');
  }
  const providers = new Map();
  const disposedError = new Error('Throttle disposed');
  let disposed = false;
  let { concurrency, rpm } = THROTTLE_DEFAULTS;

  function state(provider) {
    if (!providers.has(provider)) providers.set(provider, {
      inflight: 0, queue: new Set(), starts: [], coolingUntil: 0, consecutiveFailures: 0, timer: null,
    });
    return providers.get(provider);
  }
  function refresh(s, now) {
    let i = 0;
    while (i < s.starts.length && s.starts[i] + windowMs <= now) i++;
    if (i) s.starts.splice(0, i);
    if (s.coolingUntil <= now) s.coolingUntil = 0;
  }
  function drain(s) {
    clearTimeout(s.timer);
    s.timer = null;
    while (!disposed && s.queue.size && s.inflight < concurrency) {
      const now = Date.now();
      refresh(s, now);
      // Lowering RPM may require several timestamps to expire.
      const next = Math.max(s.coolingUntil, s.starts.length >= rpm ? s.starts[s.starts.length - rpm] + windowMs : 0);
      if (next > now) {
        s.timer = setTimeout(() => drain(s), Math.min(next - now, 2_147_483_647));
        return;
      }
      const [w] = s.queue;
      s.queue.delete(w);
      w.detach();
      s.inflight++;
      s.starts.push(now);
      let released = false;
      w.resolve(() => {
        if (released) return;
        released = true;
        s.inflight--;
        drain(s);
      });
    }
  }
  function acquire(provider, { signal } = {}) {
    if (disposed) return Promise.reject(disposedError);
    if (signal?.aborted) return Promise.reject(signal.reason);
    const s = state(provider);
    const remaining = s.coolingUntil - Date.now();
    if (remaining > 0) return Promise.reject(new ThrottleCoolingError(remaining));
    return new Promise((resolve, reject) => {
      const w = { resolve, reject, detach: () => signal?.removeEventListener('abort', abort) };
      function abort() {
        if (!s.queue.delete(w)) return;
        w.detach();
        reject(signal.reason);
        drain(s);
      }
      signal?.addEventListener('abort', abort, { once: true });
      s.queue.add(w);
      drain(s);
    });
  }
  function report(provider, outcome) {
    if (disposed) return;
    const s = state(provider);
    if (outcome.rateLimited) {
      s.consecutiveFailures++;
      const delay = outcome.retryAfterMs ?? (cooldownMs === 0 ? 0 : cooldownMs * 2 ** (s.consecutiveFailures - 1));
      const until = Date.now() + Math.min(maxCooldownMs, Math.max(0, delay));
      // Never shorten a window another in-flight request already opened.
      s.coolingUntil = Math.max(s.coolingUntil, until);
    } else if (outcome.ok && s.coolingUntil <= Date.now()) {
      // A success that started before a newer cooldown must not lift it.
      s.consecutiveFailures = s.coolingUntil = 0;
    }
    drain(s);
  }
  function view(provider) {
    const s = state(provider);
    refresh(s, Date.now());
    return { inflight: s.inflight, waiting: s.queue.size, coolingUntil: s.coolingUntil,
      consecutiveFailures: s.consecutiveFailures, rpmUsed: s.starts.length };
  }
  function setLimits({ concurrency: c = concurrency, rpm: r = rpm }) {
    if (!Number.isInteger(c) || c < 1 || c > 64 || !Number.isInteger(r) || r < 1 || r > 6000) {
      throw new RangeError('Expected concurrency in 1..64 and rpm in 1..6000');
    }
    concurrency = c;
    rpm = r;
    for (const s of providers.values()) drain(s);
  }
  function dispose() {
    disposed = true;
    for (const s of providers.values()) {
      clearTimeout(s.timer);
      s.timer = null;
      for (const w of s.queue) {
        w.detach();
        w.reject(disposedError);
      }
      s.queue.clear();
    }
  }
  setLimits(options);
  return { acquire, report, view, viewAll: () => Object.fromEntries(Array.from(providers.keys(), p => [p, view(p)])), setLimits, dispose };
}
