import assert from 'node:assert/strict';
import { once } from 'node:events';
import { type AddressInfo } from 'node:net';
import { it, type TestContext } from 'node:test';
import express from 'express';
import { installRequestLimits } from './request-limits';

async function server(t: TestContext, proxies: string[] = []) {
  const app = express();
  // Express still supplies session/audit proxy properties independently of the limiter.
  app.set('trust proxy', 1);
  const store = installRequestLimits(app, proxies);
  app.use((_req, res) => res.sendStatus(204));
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(async () => {
    store.shutdown();
    await new Promise<void>(resolve => listener.close(() => resolve()));
  });
  const origin = 'http://127.0.0.1:' + (listener.address() as AddressInfo).port;
  return (path = '/files', method = 'GET', forwarded?: string) => fetch(origin + path, {
    method, headers: forwarded ? { 'x-forwarded-for': forwarded } : undefined,
  });
}

it('gives ordinary browsing 1000 requests in 900 seconds and sends Retry-After when exhausted', async t => {
  const send = await server(t);
  const first = await send();
  assert.equal(first.headers.get('ratelimit-policy'), '1000;w=900');
  assert.equal(first.headers.get('ratelimit-remaining'), '999');
  for (let i = 1; i < 1000; i++) assert.equal((await send()).status, 204);
  const blocked = await send();
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('ratelimit-remaining'), '0');
  const retry = Number(blocked.headers.get('retry-after'));
  assert.ok(retry > 0 && retry <= 900);
});

it('limits login aliases separately from navigation and keeps the stricter mutation policy', async t => {
  const send = await server(t);
  for (let i = 0; i < 30; i++) {
    const response = await send(i % 2 ? '/LOGIN/' : '/login', 'POST');
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('ratelimit-policy'), '30;w=900');
  }
  const blocked = await send('/login', 'POST');
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await send('/login')).headers.get('ratelimit-remaining'), '999');
  assert.equal((await send('/recycle-bin/id/purge', 'POST')).headers.get('ratelimit-policy'), '100;w=900');
});

it('ignores header changes from direct peers and invalid headers from a trusted peer', async t => {
  const direct = await server(t);
  assert.equal((await direct('/files', 'GET', '100.64.0.1')).headers.get('ratelimit-remaining'), '999');
  assert.equal((await direct('/files', 'GET', '100.64.0.2')).headers.get('ratelimit-remaining'), '998');
  const proxied = await server(t, ['127.0.0.1']);
  assert.equal((await proxied('/files', 'GET', '100.64.0.1, 100.64.0.2')).headers.get('ratelimit-remaining'), '999');
  assert.equal((await proxied('/files', 'GET', 'not-an-ip')).headers.get('ratelimit-remaining'), '998');
});

it('uses separate buckets for forwarded IPv4 and Tailscale IPv6 clients at the known proxy', async t => {
  const send = await server(t, ['127.0.0.1']);
  for (const ip of ['100.64.0.1', '100.64.0.2', 'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0::2']) {
    assert.equal((await send('/files', 'GET', ip)).headers.get('ratelimit-remaining'), '999');
  }
  assert.equal((await send('/files', 'GET', 'fd7a:115c:a1e0:0:0:0:0:1')).headers.get('ratelimit-remaining'), '998');
});

it('keeps 120 chunk writes per minute in their own bucket and resets after expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const send = await server(t);
  const path = '/uploads/upload-' + 'a'.repeat(64) + '/chunks/0';
  for (let i = 0; i < 120; i++) assert.equal((await send(path, 'PUT')).status, 204);
  const blocked = await send(path, 'PUT');
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('ratelimit-policy'), '120;w=60');
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.equal((await send()).headers.get('ratelimit-remaining'), '999');
  t.mock.timers.tick(60001);
  assert.equal((await send(path, 'PUT')).headers.get('ratelimit-remaining'), '119');
  assert.equal((await send()).headers.get('ratelimit-remaining'), '998');
  t.mock.timers.tick(840000);
  assert.equal((await send()).headers.get('ratelimit-remaining'), '999');
});
