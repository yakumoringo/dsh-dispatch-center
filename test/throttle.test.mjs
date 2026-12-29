// Exercise provider isolation, timed admission, and waiter cleanup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createThrottle, ThrottleCoolingError } from '../lib/throttle.js';

function setup(t, options) {
  const gate = createThrottle(options);
  t.after(() => gate.dispose());
  return gate;
}

test('FIFO concurrency is isolated per provider', async t => {
  const g = setup(t, { concurrency: 1 });
  const first = await g.acquire('a');
  const second = g.acquire('a');
  const third = g.acquire('a');
  const other = await g.acquire('b');
  assert.deepEqual(g.viewAll().a, { inflight: 1, waiting: 2, coolingUntil: 0, consecutiveFailures: 0, rpmUsed: 1 });
  first();
  (await second)();
  (await third)();
  other();
});

test('third admission waits for rolling RPM expiry', async t => {
  const g = setup(t, { rpm: 2, windowMs: 60, concurrency: 3 });
  const start = Date.now();
  const first = g.acquire('a');
  const second = g.acquire('a');
  const third = await g.acquire('a');
  assert.ok(Date.now() - start >= 59);
  third(); (await first)(); (await second)();
});

test('cooldown rejects immediately and a stale success cannot lift it', async t => {
  const g = setup(t, { maxCooldownMs: 1000 });
  g.report('a', { rateLimited: true, retryAfterMs: 5000 });
  await assert.rejects(g.acquire('a'), e => e instanceof ThrottleCoolingError &&
    e.name === 'ThrottleCoolingError' && e.code === 'THROTTLE_COOLING' && e.retryAfterMs > 0 && e.retryAfterMs <= 1000);
  assert.equal(g.view('a').waiting, 0);
  g.report('a', { ok: true });
  assert.ok(g.view('a').coolingUntil > Date.now(), 'a success that started earlier must not lift an active cooldown');
  assert.equal(g.view('a').consecutiveFailures, 1);
});

test('a rate limit never shortens an open window', t => {
  const g = setup(t, { maxCooldownMs: 60_000 });
  g.report('a', { rateLimited: true, retryAfterMs: 30_000 });
  const first = g.view('a').coolingUntil;
  g.report('a', { rateLimited: true, retryAfterMs: 1_000 });
  assert.ok(g.view('a').coolingUntil >= first);
});

test('success after expiry clears the failure streak', async t => {
  const g = setup(t, { maxCooldownMs: 25 });
  g.report('a', { rateLimited: true, retryAfterMs: 25 });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(g.view('a').coolingUntil, 0);
  g.report('a', { ok: true });
  assert.equal(g.view('a').consecutiveFailures, 0);
  (await g.acquire('a'))();
});

test('consecutive rate limits double the backoff', t => {
  const g = setup(t, { cooldownMs: 500 });
  g.report('a', { rateLimited: true });
  const first = g.view('a').coolingUntil;
  g.report('a', { rateLimited: true });
  assert.ok(g.view('a').coolingUntil >= first + 500);
  assert.equal(g.view('a').consecutiveFailures, 2);
});

test('abort removes waiter and preserves reason', async t => {
  const g = setup(t);
  const release = await g.acquire('a');
  const c = new AbortController();
  const reason = new Error('cancelled');
  const waiter = g.acquire('a', { signal: c.signal });
  c.abort(reason);
  await assert.rejects(waiter, e => e === reason);
  assert.equal(g.view('a').waiting, 0);
  release();
});

test('release is idempotent and disposal rejects RPM waiters', async t => {
  const g = setup(t, { rpm: 1 });
  const release = await g.acquire('a');
  const queued = g.acquire('a');
  release(); release();
  assert.equal(g.view('a').inflight, 0);
  g.dispose();
  await assert.rejects(queued, /disposed/i);
  assert.equal(g.view('a').waiting, 0);
});

test('limit changes validate bounds and wake waiters', async t => {
  const g = setup(t);
  for (const limits of [{ concurrency: 0 }, { concurrency: 65 }, { rpm: 6001 }, { rpm: 1.5 }]) {
    assert.throws(() => g.setLimits(limits), RangeError);
  }
  const first = await g.acquire('a');
  const second = g.acquire('a');
  g.setLimits({ concurrency: 2 });
  (await second)(); first();
});
