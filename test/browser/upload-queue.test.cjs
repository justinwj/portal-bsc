const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { dirname, join } = require('node:path');
const { it, before, after } = require('node:test');
const { compile } = require('handlebars');

const chunkBytes = 16 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const { launchChrome, until } = require('./chrome.cjs');

const sources = new Set(['/css/styles.css', '/js/uploads.js', '/js/upload-queue.js', '/js/queue-view.js']);
const modules = new Set(['sha2.js', '_md.js', '_u64.js', 'utils.js']);
const hashModulePath = dirname(require.resolve('@noble/hashes/sha2.js'));

function filesFixture(...files) {
  return files.map(([name, size, byte]) => ({ name, size, byte }));
}

async function uploadFixture() {
  const template = compile(await readFile('views/uploads.hbs', 'utf8'));
  const expectedFiles = new Map();
  const uploads = new Map();
  const events = [];
  const pendingChunks = new Map();
  const failedChunks = new Set();
  const errors = [];
  const sessions = new Map();
  const authEvents = [];
  const html = { 'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'" };
  const server = createServer(async (req, res) => {
    const { pathname: path, searchParams } = new URL(req.url, 'http://localhost');
    function send(status, headers, data) {
      res.writeHead(status, headers);
      res.end(data);
    }
    const json = (status, value) => send(status, { 'content-type': 'application/json' }, JSON.stringify(value));
    try {
      if (path === '/favicon.ico') return send(204);
      if (sources.has(path)) {
        return send(200, { 'content-type': path.endsWith('.css') ? 'text/css' : 'application/javascript' }, await readFile('public' + path));
      }
      if (path.startsWith('/uploads/hash/') && modules.has(path.split('/').at(-1))) {
        return send(200, { 'content-type': 'application/javascript' }, await readFile(join(hashModulePath, path.split('/').at(-1))));
      }
      if (path === '/uploads') {
        const ownerId = searchParams.get('owner');
        return send(200, { ...html, 'set-cookie': 'fixture-owner=' + encodeURIComponent(ownerId) + '; Path=/' },
          '<!doctype html><link rel="stylesheet" href="/css/styles.css">' + template({ ownerId, csrfToken: 'fixture-csrf' }));
      }
      if (path.startsWith('/files/')) {
        const row = uploads.get(path.split('/').at(-1));
        assert.equal(row.state, 'committed');
        return send(200, html, '<!doctype html><title>Completed file</title><p id="published-digest">' + row.digest + '</p>');
      }

      const owner = decodeURIComponent(/fixture-owner=([^;]+)/.exec(req.headers.cookie || '')?.[1] || '');
      const auth = sessions.get(owner) || { owner, csrf: 'fixture-csrf', minutes: 60 };
      if (auth.expired) return json(req.method === 'GET' ? 401 : 403, { statusCode: req.method === 'GET' ? 401 : 403, code: 'INVALID_CSRF', message: 'Invalid or missing CSRF token' });
      const expiresAt = Date.now() + auth.minutes * 60_000;
      if (path === '/uploads/session' && req.method === 'GET') return json(200, { ownerId: auth.owner, csrfToken: auth.csrf, expiresAt });
      assert.equal(req.headers['x-csrf-token'], auth.csrf);
      if (path === '/uploads/session/prepare' || path === '/uploads/session/end') {
        authEvents.push({ owner, action: path.split('/').at(-1) });
        if (path.endsWith('/prepare')) auth.minutes = 120;
        return json(200, { expiresAt: Date.now() + auth.minutes * 60_000 });
      }
      if (sessions.has(owner)) authEvents.push({ owner, action: 'resume-request', csrf: req.headers['x-csrf-token'] });
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts);

      if (path === '/uploads/intents' && req.method === 'POST') {
        const metadata = JSON.parse(body);
        const id = 'upload-' + sha256(metadata.idempotencyKey);
        const file = expectedFiles.get(metadata.originalFilename);
        assert.ok(file);
        assert.equal(metadata.sizeBytes, String(file.size));
        assert.equal(metadata.protocol, 'chunks-v1');
        assert.equal(uploads.has(id), false, 'Unexpected new intent for a resumed upload');
        const row = { id, file, offset: 0, state: 'reserved', hash: createHash('sha256') };
        uploads.set(id, row);
        events.push({ name: file.name, action: 'reserve' });
        return json(201, status(row));
      }

      const [, id, offsetText, completion] = /^\/uploads\/(upload-[0-9a-f]{64})(?:\/(?:chunks\/(\d+)|(complete)))?$/.exec(path) || [];
      const row = uploads.get(id);
      assert.ok(row, 'Unexpected upload request ' + path);
      const { file } = row;
      if (req.method === 'GET') {
        events.push({ name: file.name, action: 'status' });
        return json(200, status(row));
      }
      if (req.method === 'PUT') {
        const offset = Number(offsetText);
        assert.equal(offset, row.offset, 'Chunk must start at the last acknowledged offset');
        assert.equal(body.length, Math.min(chunkBytes, file.size - offset));
        assert.equal(req.headers['x-chunk-sha256'], sha256(body));
        assert.ok(body.equals(Buffer.alloc(body.length, file.byte)), 'Chunk must contain the original bytes');
        row.hash.update(body);
        row.offset += body.length;
        row.state = 'receiving';
        events.push({ name: file.name, action: 'chunk', offset });
        if (offset === 0 && pendingChunks.has(file.name)) await pendingChunks.get(file.name).promise;
        if (offset === 0 && failedChunks.delete(file.name)) {
          return json(503, { statusCode: 503, message: 'Chunk response interrupted after storage' });
        }
        return json(200, status(row));
      }
      if (req.method === 'DELETE') {
        assert.equal(row.state, 'receiving');
        row.state = 'aborted';
        events.push({ name: file.name, action: 'cancel' });
        return json(200, { id, state: row.state });
      }
      assert.equal(req.method, 'POST');
      assert.equal(completion, 'complete');
      assert.equal(row.offset, file.size);
      row.digest = row.hash.digest('hex');
      assert.equal(row.digest, sha256(Buffer.alloc(file.size, file.byte)));
      assert.equal(JSON.parse(body).sha256, row.digest);
      row.state = 'committed';
      events.push({ name: file.name, action: 'complete' });
      return json(200, status(row));
    } catch (error) {
      errors.push(error);
      if (!res.destroyed) json(500, { statusCode: 500, message: error.message });
    }
  });

  function status({ id, offset, state }) {
    return { id, state, offset, chunkBytes, protocol: 'chunks-v1' };
  }
  function holdFirstChunk(name) {
    const { promise, resolve } = Promise.withResolvers();
    pendingChunks.set(name, { promise, resolve });
    return resolve;
  }

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port, uploads, events, holdFirstChunk, errors, authEvents,
    auth: (owner, context) => sessions.set(owner, context),
    failFirstChunkResponse: name => failedChunks.add(name),
    expect: files => files.forEach(file => expectedFiles.set(file.name, file)),
    async close() {
      for (const { resolve } of pendingChunks.values()) resolve();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

let chrome, fixture;
before(async () => {
  fixture = await uploadFixture();
  chrome = await launchChrome();
}, { timeout: 25_000 });
after(async () => {
  try { await chrome?.close(); }
  finally { await fixture?.close(); }
  if (fixture) assert.deepEqual(fixture.errors, []);
});

async function pageReady(page) {
  await until(() => page.evaluate("document.readyState === 'complete' && !!document.getElementById('queue-files')"), 'Upload page did not render');
}

async function openQueue(owner) {
  const url = fixture.url + '/uploads?owner=' + owner;
  const { targetId } = await chrome.call('Target.createTarget', { url: 'about:blank' });
  const page = await chrome.page(targetId);
  await page.send('Page.navigate', { url });
  await pageReady(page);
  return { ...page, url };
}

async function pick(page, selector, files) {
  await page.evaluate('(' + ((selector, files) => {
    const picker = document.querySelector(selector);
    const selection = new DataTransfer();
    for (const { name, size, byte } of files) {
      selection.items.add(new File([new Uint8Array(size).fill(byte)], name));
    }
    picker.files = selection.files;
    picker.dispatchEvent(new Event('change', { bubbles: true }));
  }).toString() + ')(' + JSON.stringify(selector) + ',' + JSON.stringify(files) + ')');
}

async function click(page, selector) {
  const { x, y } = await page.evaluate('(' + (selector => {
    const target = document.querySelector(selector);
    target.scrollIntoView({ block: 'center' });
    const { x, y, width, height } = target.getBoundingClientRect();
    return { x: x + width / 2, y: y + height / 2 };
  }).toString() + ')(' + JSON.stringify(selector) + ')');
  await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

const queueRows = '#queue-rows li';
async function completionLinks(page) {
  return page.evaluate("Array.from(document.querySelectorAll('[data-link]:not([hidden])'), link => ({" +
    'href: link.href, target: link.target, rel: link.rel, label: link.textContent.trim()}))');
}

async function waitForLinks(page, count) {
  return until(async () => {
    const links = await completionLinks(page);
    return links.length === count ? links : undefined;
  }, 'Queue did not render ' + count + ' completion links');
}

async function assertAcknowledgementHighlight(page, expectedName, expectedText) {
  const rows = await page.evaluate('(' + (() => Array.from(document.querySelectorAll('#queue-rows li'), row => {
    const text = row.querySelector('[data-acknowledged]');
    const style = getComputedStyle(text);
    return {
      name: row.querySelector('[data-name]').textContent,
      text: text.textContent,
      status: row.querySelector('[data-state]').textContent,
      size: parseFloat(style.fontSize),
      normalSize: parseFloat(getComputedStyle(text.parentElement).fontSize),
      underline: style.textDecorationLine,
      color: style.textDecorationColor,
      thickness: style.textDecorationThickness,
    };
  })).toString() + ')()');
  assert.deepEqual(rows.filter(row => row.underline === 'underline').map(row => row.name),
    expectedName ? [expectedName] : []);
  for (const row of rows) {
    const active = row.name === expectedName;
    assert.equal(row.size, row.normalSize * (active ? 1.5 : 1), row.name + ' acknowledged-byte font size');
    if (active) {
      assert.equal(row.text, expectedText);
      assert.equal(row.status, 'Processing');
      assert.equal(row.color, 'rgb(46, 230, 76)');
      assert.equal(row.thickness, '2px');
    }
  }
}

function actions(name) {
  return fixture.events.filter(event => event.name === name).map(({ action, offset }) => offset === undefined ? action : offset);
}

it('opens the completed file in another tab while the original queue finishes all files', { timeout: 45_000 }, async () => {
  const files = filesFixture(['first.txt', 13, 41], ['active.txt', chunkBytes + 7, 77], ['last.txt', 17, 113]);
  fixture.expect(files);
  const releaseFirst = fixture.holdFirstChunk('first.txt');
  const release = fixture.holdFirstChunk('active.txt');
  const original = await openQueue('completion-links');
  let completed;
  try {
    await original.evaluate('window.queueDocument = true');
    await pick(original, '#queue-files', files);
    await assertAcknowledgementHighlight(original);
    await click(original, '#queue-start');
    await until(() => actions('first.txt').includes(0), 'First file did not begin uploading');
    await assertAcknowledgementHighlight(original, 'first.txt', '0 of 13 bytes acknowledged');
    releaseFirst();
    await until(() => actions('active.txt').includes(0), 'Second file did not begin uploading');
    const [firstLink] = await waitForLinks(original, 1);
    await assertAcknowledgementHighlight(original, 'active.txt', '0 of 16,777,223 bytes acknowledged');
    assert.deepEqual(actions('active.txt'), ['reserve', 0]);
    assert.deepEqual(actions('last.txt'), []);

    await click(original, queueRows + ':first-child [data-link]');
    const opened = await until(async () => {
      const { targetInfos } = await chrome.call('Target.getTargets');
      assert.equal(targetInfos.find(target => target.targetId === original.targetId)?.url, original.url,
        'Clicking the completed link navigated the upload tab away');
      return targetInfos.find(target => target.type === 'page' && target.targetId !== original.targetId && target.url === firstLink.href);
    }, 'Clicking the completed link did not open a separate browser tab');
    completed = await chrome.page(opened.targetId);
    const first = [...fixture.uploads.values()].find(row => row.file.name === files[0].name);
    await until(() => completed.evaluate("document.querySelector('#published-digest')?.textContent"), 'Completed file did not open');
    assert.equal(await completed.evaluate("document.querySelector('#published-digest').textContent"), first.digest);
    assert.equal(await completed.evaluate('window.opener === null'), true);
    assert.equal(await original.evaluate('window.queueDocument'), true);
    assert.deepEqual(actions('active.txt'), ['reserve', 0]);
    release();

    const links = await waitForLinks(original, 3);
    await assertAcknowledgementHighlight(original);
    assert.equal(await original.evaluate('window.queueDocument'), true);
    assert.equal(await original.evaluate('location.href'), original.url);
    assert.deepEqual(links.map(link => link.href),
      files.map(file => fixture.url + '/files/' + [...fixture.uploads.values()].find(row => row.file === file).id));
    for (const link of links) {
      assert.equal(link.label, 'Open completed file in new tab');
      assert.equal(link.target, '_blank');
      assert.deepEqual(new Set(link.rel.split(/\s+/)), new Set(['noopener', 'noreferrer']));
    }
    assert.deepEqual(actions('active.txt'), ['reserve', 0, chunkBytes, 'complete']);
    assert.deepEqual(actions('last.txt'), ['reserve', 0, 'complete']);

    await original.send('Page.reload');
    await pageReady(original);
    assert.deepEqual(await waitForLinks(original, 3), links);
    await click(original, queueRows + ':first-child [data-remove]');
    assert.deepEqual(await waitForLinks(original, 2), links.slice(1));
  } finally {
    releaseFirst();
    release();
    await completed?.close();
    await original.close();
  }
});

it('manual reload requires reselection and resumes from the acknowledged chunk', { timeout: 45_000 }, async () => {
  const files = filesFixture(['manual-reload.txt', chunkBytes + 5, 54]);
  fixture.expect(files);
  const release = fixture.holdFirstChunk(files[0].name);
  const page = await openQueue('manual-reload');
  try {
    await page.evaluate('window.queueDocument = true');
    await pick(page, '#queue-files', files);
    await click(page, '#queue-start');
    await until(() => actions(files[0].name).includes(0), 'First chunk did not start');
    await page.send('Emulation.setDeviceMetricsOverride', { width: 320, height: 844, deviceScaleFactor: 1, mobile: false });
    await assertAcknowledgementHighlight(page, files[0].name, '0 of 16,777,221 bytes acknowledged');
    const layout = await page.evaluate('(' + (() => {
      const text = document.querySelector('[data-acknowledged]');
      const original = text.textContent;
      try {
        // Test large counts without allocating a multi-gigabyte file.
        text.textContent = '2,113,929,216 of 2,972,471,694 bytes acknowledged';
        const range = document.createRange();
        range.selectNodeContents(text);
        const lines = [...range.getClientRects()];
        return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
          lines: lines.length, visible: lines.every(line => line.left >= 0 && line.right <= innerWidth),
          overflowing: [...document.querySelectorAll('body *')].filter(element => element.getBoundingClientRect().right > innerWidth)
            .map(element => element.id || element.tagName + '.' + element.className) };
      } finally {
        text.textContent = original;
      }
    }).toString() + ')()');
    assert.equal(layout.width, 320);
    assert.ok(layout.lines > 1 && layout.visible, 'Large counts must wrap within the viewport');
    assert.ok(layout.scrollWidth <= layout.width, 'Queue page must not scroll horizontally at 320 px: ' + layout.overflowing.join(', '));
    await page.evaluate("document.getElementById('queue-pause').focus()");
    const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await page.send('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
    await until(() => page.evaluate("document.getElementById('queue-pause').disabled"), 'Keyboard activation did not pause the queue');
    await assertAcknowledgementHighlight(page);
    release();
    await until(() => page.evaluate("document.getElementById('queue-status').textContent.includes('Queue paused.')"), 'Queue did not pause');
    assert.equal(await page.evaluate("document.querySelector('[data-acknowledged]').textContent"),
      '16,777,216 of 16,777,221 bytes acknowledged');
    await page.send('Page.reload');
    await pageReady(page);
    await until(() => page.evaluate("!window.queueDocument && !document.querySelector('[data-reselect]').hidden"),
      'Manual reload did not require reselection');
    assert.deepEqual(actions(files[0].name), ['reserve', 0]);
    await pick(page, '[data-attach]', files);
    await click(page, '#queue-start');
    await waitForLinks(page, 1);
    assert.deepEqual(actions(files[0].name), ['reserve', 0, 'status', chunkBytes, 'complete']);
  } finally {
    release();
    await page.close();
  }
});

it('an interrupted response reconciles the remote chunk before resuming the queue', { timeout: 45_000 }, async () => {
  const files = filesFixture(['interrupted.txt', chunkBytes + 3, 67], ['after-interruption.txt', 13, 87]);
  fixture.expect(files);
  fixture.failFirstChunkResponse(files[0].name);
  const page = await openQueue('interrupted-response');
  try {
    await pick(page, '#queue-files', files);
    await click(page, '#queue-start');
    await until(() => page.evaluate("document.getElementById('queue-status').textContent.includes('Chunk response interrupted')"),
      'Queue did not report the interrupted transfer');
    await assertAcknowledgementHighlight(page);
    assert.deepEqual(actions(files[0].name), ['reserve', 0]);
    assert.deepEqual(actions(files[1].name), []);
    await click(page, '#queue-start');
    await waitForLinks(page, 2);
    assert.deepEqual(actions(files[0].name), ['reserve', 0, 'status', chunkBytes, 'complete']);
    assert.deepEqual(actions(files[1].name), ['reserve', 0, 'complete']);
  } finally {
    await page.close();
  }
});

it('active cancellation waits for the acknowledged chunk and leaves the next item queued', async () => {
  const files = filesFixture(['cancel-active.txt', chunkBytes + 3, 18], ['after-cancel.txt', 9, 32]);
  fixture.expect(files);
  const release = fixture.holdFirstChunk(files[0].name);
  const page = await openQueue('active-cancellation');
  try {
    await pick(page, '#queue-files', files);
    await click(page, '#queue-start');
    await until(() => actions(files[0].name).includes(0), 'Chunk did not start');
    const cancel = queueRows + ':first-child [data-cancel]';
    assert.equal(await page.evaluate("document.querySelector(" + JSON.stringify(cancel) + ").disabled"), false);
    await page.evaluate('window.confirm = () => true');
    await click(page, cancel);
    await assertAcknowledgementHighlight(page);
    assert.deepEqual(actions(files[0].name), ['reserve', 0]);
    release();
    await until(() => page.evaluate("document.getElementById('queue-status').textContent.includes('storage released')"),
      'Queue did not report verified cancellation');
    assert.deepEqual(actions(files[0].name), ['reserve', 0, 'status', 'cancel']);
    assert.deepEqual(actions(files[1].name), []);
    assert.match(await page.evaluate("document.querySelector('[data-remove]').textContent"), /Clear cancelled item/);
    await click(page, queueRows + ':first-child [data-remove]');
    await click(page, '#queue-start');
    await waitForLinks(page, 1);
    assert.deepEqual(actions(files[1].name), ['reserve', 0, 'complete']);
    assert.equal(await page.evaluate("document.querySelector('[data-remove]').textContent"), 'Clear completed item');
  } finally {
    release();
    await page.close();
  }
});

it('an expired queue uses fresh owner-bound CSRF and resumes the same reservation and offset in the same browser tab', async () => {
  const name = 'auth-recovery.txt', owner = 'queue-auth-recovery';
  const files = filesFixture([name, chunkBytes + 3, 72], ['after-auth-recovery.txt', 9, 11]);
  fixture.expect(files);
  fixture.auth(owner, { owner, csrf: 'fixture-csrf', minutes: 10 });
  const release = fixture.holdFirstChunk(name);
  const page = await openQueue(owner);
  try {
    await pick(page, '#queue-files', files);
    await click(page, '#queue-start');
    await until(() => actions(name).includes(0), 'First chunk did not reach the server');
    assert.equal(fixture.authEvents.filter(event => event.owner === owner && event.action === 'prepare').length, 1);
    fixture.auth(owner, { expired: true });
    release();
    await until(() => page.evaluate("document.getElementById('queue-status').textContent.includes('Sign in again')"),
      'Queue did not explain the need to sign in again');
    await assertAcknowledgementHighlight(page);
    assert.deepEqual(actions(name), ['reserve', 0]);
    assert.deepEqual(actions(files[1].name), []);

    fixture.auth(owner, { owner: 'another-account', csrf: 'other-token', minutes: 60 });
    await click(page, '#queue-start');
    await until(() => page.evaluate("document.getElementById('queue-status').textContent.includes('original account')"),
      'Different account was not refused');
    assert.deepEqual(actions(name), ['reserve', 0]);

    fixture.auth(owner, { owner, csrf: 'new-queue-csrf', minutes: 60 });
    const releaseNext = fixture.holdFirstChunk(files[1].name);
    try {
      await click(page, '#queue-start');
      await until(() => actions(files[1].name).includes(0), 'Queue did not advance after reauthentication');
      await assertAcknowledgementHighlight(page, files[1].name, '0 of 9 bytes acknowledged');
    } finally {
      releaseNext();
    }
    await waitForLinks(page, 2);
    await assertAcknowledgementHighlight(page);
    assert.deepEqual(actions(name), ['reserve', 0, 'status', chunkBytes, 'complete']);
    assert.deepEqual(actions(files[1].name), ['reserve', 0, 'complete']);
    assert.ok(fixture.authEvents.some(event => event.owner === owner && event.action === 'resume-request' && event.csrf === 'new-queue-csrf'));
    assert.equal(await page.evaluate('location.href'), page.url);
  } finally {
    release();
    await page.close();
  }
});
