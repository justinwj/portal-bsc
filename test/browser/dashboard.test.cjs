const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { it } = require('node:test');
const { create } = require('handlebars');
const { launchChrome, until } = require('./chrome.cjs');

it('dashboard links, focus, and usage indicators work at desktop, tablet, and mobile widths', { timeout: 45_000 }, async () => {
  const templates = create();
  templates.registerHelper('eq', (left, right) => left === right);
  try {
    templates.registerPartial('dashboard-storage', await readFile('views/partials/dashboard-storage.hbs', 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const layout = templates.compile(await readFile('views/layouts/main.hbs', 'utf8'));
  const dashboard = templates.compile(await readFile('views/dashboard.hbs', 'utf8'));
  const css = await readFile('public/css/styles.css');
  const longTitle = 'Engineering-survey-' + 'x'.repeat(160);
  const storage = {
    metrics: [
      { key: 'limit', label: 'Quota', text: '1 GB', bytes: '1000000000' },
      { key: 'used', label: 'Used storage', text: '400 MB', bytes: '400000000' },
      { key: 'remaining', label: 'Remaining quota', text: '600 MB', bytes: '600000000' },
    ],
    progress: { percent: '40', value: 40 },
    warnings: [],
  };
  const fixture = { title: 'Dashboard', user: { username: 'Engineering-account', role: 'admin' },
    personal: storage, uploads: { count: 1, hasReservations: true },
    recent: [{ title: longTitle, href: '/files/example', size: '400 MB', visibility: 'Private',
      project: 'invSys', added: '2026-10-01' }],
    administrator: { storage, active: 3, pending: 1, warnings: [] },
  };
  const html = layout({ ...fixture, body: dashboard(fixture) });
  const links = new Set(['/uploads/pending', '/uploads', '/files', '/files/example', '/projects/invsys',
    '/recycle-bin', '/admin/settings', '/admin/settings/uploads', '/admin/users']);
  const server = createServer((req, res) => {
    if (req.url === '/css/styles.css') {
      res.writeHead(200, { 'content-type': 'text/css' });
      return res.end(css);
    }
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "default-src 'self'; style-src 'self'" });
      return res.end(html);
    }
    if (links.has(req.url)) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><h1>Destination loaded</h1>');
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  let chrome;
  try {
    chrome = await launchChrome();
    const { targetId } = await chrome.call('Target.createTarget', { url: 'about:blank' });
    const page = await chrome.page(targetId);
    await page.send('Page.navigate', { url });
    await until(() => page.evaluate("location.pathname === '/' && document.readyState === 'complete' && !!document.querySelector('main')"),
      'Dashboard did not render');
    for (const width of [1440, 768, 390, 320]) {
      await page.send('Emulation.setDeviceMetricsOverride', { width, height: 850, deviceScaleFactor: 1, mobile: false });
      const metrics = await page.evaluate('({ viewport: innerWidth, content: document.documentElement.scrollWidth })');
      assert.equal(metrics.viewport, width);
      assert.ok(metrics.content <= width, 'Dashboard content overflows a ' + width + ' px viewport');
    }

    const actualLinks = await page.evaluate("Array.from(document.querySelectorAll('main a'), link => link.pathname)");
    for (const link of links) assert.ok(actualLinks.includes(link), 'Missing dashboard link to ' + link);
    const progress = await page.evaluate(`Array.from(document.querySelectorAll('main progress'), meter => ({
      value: meter.value, label: meter.getAttribute('aria-label'), text: meter.getAttribute('aria-valuetext')
    }))`);
    assert.deepEqual(progress, [
      { value: 40, label: 'Personal storage usage', text: '40% used' },
      { value: 40, label: 'Global storage usage', text: '40% used' },
    ]);

    async function key(value) {
      await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: value, code: value });
      await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: value, code: value });
    }
    let reached;
    for (let i = 0; i < 26; i++) {
      await key('Tab');
      reached = await page.evaluate("document.activeElement.pathname === '/uploads/pending'");
      if (reached) break;
    }
    assert.equal(reached, true, 'Pending uploads was not reachable by Tab');
    assert.equal(await page.evaluate("document.activeElement.matches(':focus-visible')"), true);
    await key('Enter');
    await until(() => page.evaluate("location.pathname === '/uploads/pending' && document.querySelector('h1')?.textContent === 'Destination loaded'"),
      'Keyboard activation did not open Pending uploads');
  } finally {
    try { await chrome?.close(); }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
});
