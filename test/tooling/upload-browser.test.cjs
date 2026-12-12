const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { it } = require('node:test');
const vm = require('node:vm');
function browser(fetch) {
  let submit, sequence = 0;
  const status = { textContent: '' }, button = { disabled: false }, navigations = [];
  const form = { elements: { file: { files: [{ name: 'a.txt', size: 3, lastModified: 1 }] }, title: { value: 'Title' }, description: { value: '' }, visibility: {value:'all-members'}, _csrf: { value: 'csrf' } }, querySelector: () => button, addEventListener: (_event, handler) => { submit = handler; } };
  vm.runInNewContext(readFileSync('public/js/uploads.js', 'utf8'), { document: { getElementById: id => id === 'upload-form' ? form : id === 'upload-status' ? status : null }, crypto: { randomUUID: () => `key-${++sequence}` }, fetch, location: { assign: url => navigations.push(url) }, Error });
  return { submit: () => submit({ preventDefault() {} }), form, status, navigations };
}
const response = body => ({ ok: true, status: 200, json: async () => body });
for(const visibility of ['all-members','selected-members','private'])it(`browser submits ${visibility} as durable upload metadata`,async()=>{
  let submitted;
  const client=browser(async(url,options)=>{
    if(url==='/uploads/intents'){submitted=JSON.parse(options.body);return response({id:'upload-known',state:'reserved'});}
    return response({id:'upload-known',state:'committed'});
  });
  client.form.elements.visibility.value=visibility;await client.submit();assert.equal(submitted.visibility,visibility);
});
it('browser explains a plain-text 429 without showing a JSON parser error or retrying automatically', async () => {
  let requests=0;const client=browser(async()=>{requests++;return{ok:false,status:429,json:async()=>{throw new SyntaxError('Unexpected token in private server text');}};});
  await client.submit();assert.match(client.status.textContent,/too many requests.*wait/i);assert.doesNotMatch(client.status.textContent,/Unexpected token|private server/);assert.equal(requests,1);assert.equal(client.navigations.length,0);
});
it('browser handles a non-JSON service failure without exposing its response body', async () => {
  const client=browser(async()=>({ok:false,status:502,json:async()=>{throw new SyntaxError('private proxy paths');}}));
  await client.submit();assert.match(client.status.textContent,/unexpected response.*status/i);assert.doesNotMatch(client.status.textContent,/private proxy/);
});
it('browser retries a lost intent acknowledgement with the same idempotency key', async () => {
  const keys = []; let first = true;
  const client = browser(async (url, options) => {
    if (url === '/uploads/intents') { keys.push(JSON.parse(options.body).idempotencyKey); if (first) { first = false; throw Error('lost intent acknowledgement'); } return response({ id: 'upload-known', state: 'reserved' }); }
    return response({ id: 'upload-known', state: 'committed' });
  });
  await client.submit(); await client.submit(); assert.equal(keys.length, 2); assert.equal(keys[0], keys[1]);
});
it('browser checks durable status after a lost body response instead of creating or uploading another file', async () => {
  let intents = 0, bodies = 0, statuses = 0;
  const client = browser(async (url, options) => {
    if (url === '/uploads/intents') { intents++; return response({ id: 'upload-known', state: 'reserved' }); }
    if (options?.method === 'PUT') { bodies++; throw Error('server committed but response was lost'); }
    statuses++; return response({ id: 'upload-known', state: 'committed' });
  });
  await client.submit(); await client.submit(); assert.equal(intents, 1); assert.equal(bodies, 1); assert.equal(statuses, 1); assert.equal(client.navigations.at(-1), '/files/upload-known');
});
it('browser prevents overlapping submissions while an intent is outstanding', async () => {
  let release; const pending = new Promise(resolve => { release = resolve; }); let intents = 0;
  const client = browser(async url => { if (url === '/uploads/intents') { intents++; await pending; return response({ id: 'upload-known', state: 'reserved' }); } return response({ id: 'upload-known', state: 'committed' }); });
  const first = client.submit(), second = client.submit(); release(); await Promise.all([first, second]); assert.equal(intents, 1);
});
it('upload form does not fall back to a GET exposing filenames or metadata in the URL', () => {
  const html = readFileSync('views/uploads.hbs', 'utf8'); assert.match(html, /<form[^>]*method="POST"/i);
});

const { existsSync } = require('node:fs');
const { createHash, randomUUID } = require('node:crypto');
const queueScript = 'public/js/upload-queue.js';
const sizedFile = (content, name = 'project.zip') => Object.assign(new Blob([content]), { name, lastModified: 123 });
const sha = async file => createHash('sha256').update(Buffer.from(await file.arrayBuffer())).digest('hex');

function queueFixture(prior) {
  assert.ok(existsSync(queueScript), 'The upload page needs a durable queue controller');
  const Queue = vm.runInNewContext(readFileSync(queueScript, 'utf8') + '\nUploadQueue');
  const shared = prior || { saved: '', remote: new Map(), events: [], fail: {} };
  const { remote, events, fail } = shared;
  const view = row => ({ id: row.id, state: row.state, protocol: 'chunks-v1', offset: row.offset, chunkBytes: 16 * 1024 * 1024 });
  const idFor = key => 'upload-' + createHash('sha256').update(key).digest('hex');
  const queue = new Queue({
    id: randomUUID, fingerprint: sha,
    read: () => shared.saved, write: saved => { shared.saved = saved; },
    api: {
      reservationId: idFor,
      async reserve(data, key) {
        const id = idFor(key);
        events.push(['reserve', id, data]);
        if (!remote.has(id)) remote.set(id, { id, state: 'reserved', offset: 0, data, bytes: [] });
        if (fail.reserve) { fail.reserve = false; throw Error('lost reserve acknowledgement'); }
        return view(remote.get(id));
      },
      async status(id) { events.push(['status', id]); return view(remote.get(id)); },
      async chunk(id, offset, blob) {
        const row = remote.get(id);
        events.push(['chunk', id, offset, blob.size]);
        if (fail.chunk) { fail.chunk = false; throw Error('Too many requests. Wait before retrying.'); }
        assert.equal(row.offset, offset);
        row.bytes.push(blob);
        row.offset += blob.size;
        row.state = 'receiving';
        fail.onChunk?.();
        if (fail.chunkAck) { fail.chunkAck = false; throw Error('browser disconnected before chunk acknowledgement'); }
        return view(row);
      },
      async complete(id, digest) {
        const row = remote.get(id);
        events.push(['complete', id]);
        if (fail.validation) throw Error('Archive validation failed');
        assert.equal(await sha(new Blob(row.bytes)), digest);
        row.state = 'committed';
        if (fail.complete) { fail.complete = false; throw Error('lost completion acknowledgement'); }
        return view(row);
      },
      async cancel(id) {
        events.push(['cancel', id]);
        remote.get(id).state = 'aborted';
        if (fail.cancel) { fail.cancel = false; throw Error('lost cancellation acknowledgement'); }
        return { id, state: 'aborted' };
      },
    },
  });
  return { queue, shared, events, fail };
}

for (const count of [2, 10, 100]) it('queues ' + count + ' files with separate identities and no early reservations', () => {
  const { queue, events, shared } = queueFixture();
  const sameFile = sizedFile('same metadata and content');
  queue.add(Array(count).fill(sameFile));
  assert.equal(queue.items.length, count);
  assert.equal(new Set(queue.items.map(item => item.key)).size, count);
  assert.equal(events.length, 0);
  assert.equal(JSON.parse(shared.saved).length, count);
});

it('starts once, processes only one reservation at a time, and preserves per-file access and metadata', async () => {
  const { queue, events, shared } = queueFixture();
  queue.add([sizedFile('first'), sizedFile('other')]);
  queue.edit(queue.items[0].key, { title: 'First', description: 'Survey', projectId: 'invsys', visibility: 'private' });
  queue.edit(queue.items[1].key, { title: 'Second', description: 'Models', projectId: '', visibility: 'selected-members' });
  await Promise.all([queue.start(), queue.start()]);
  assert.deepEqual(events.map(event => event[0]), ['reserve', 'chunk', 'complete', 'reserve', 'chunk', 'complete']);
  assert.equal(new Set(events.filter(event => event[0] === 'reserve').map(event => event[1])).size, 2);
  assert.deepEqual(events.filter(event => event[0] === 'reserve').map(([, , row]) => [row.title, row.description, row.projectId, row.visibility]),
    [['First', 'Survey', 'invsys', 'private'], ['Second', 'Models', undefined, 'selected-members']]);
  assert.ok(queue.items.every(item => item.phase === 'complete'));
  assert.equal(JSON.parse(shared.saved).some(item => Object.hasOwn(item, 'file')), false);
});

it('pauses between acknowledged chunks, requires a matching digest after reload, and resumes without retransmission', async () => {
  const initial = queueFixture();
  const original = sizedFile(Buffer.alloc(16 * 1024 * 1024 + 1, 42));
  initial.queue.add([original, sizedFile('next')]);
  initial.fail.onChunk = () => initial.queue.pause();
  await initial.queue.start();
  assert.deepEqual(initial.events.map(event => event[0]), ['reserve', 'chunk']);
  delete initial.fail.onChunk;
  const { queue, events } = queueFixture(initial.shared);
  const first = queue.items[0].key;
  queue.attach(first, sizedFile(Buffer.alloc(original.size, 99)));
  await queue.start();
  assert.match(queue.message, /SHA-256|same file/i);
  assert.equal(events.filter(event => event[0] === 'chunk').length, 1);
  queue.attach(first, original);
  queue.attach(queue.items[1].key, sizedFile('next'));
  await queue.start();
  assert.deepEqual(events.filter(event => event[0] === 'chunk' && event[1] === queue.items[0].reservationId).map(event => event[2]),
    [0, 16 * 1024 * 1024]);
  assert.ok(queue.items.every(item => item.phase === 'complete'));
});

it('reuses a lost reserve identity and reconciles lost completion before reserving the next file', async () => {
  const { queue, events, fail } = queueFixture();
  queue.add([sizedFile('a'), sizedFile('b')]);
  fail.reserve = true;
  await queue.start();
  assert.deepEqual(events.map(event => event[0]), ['reserve']);
  fail.complete = true;
  await queue.start();
  assert.equal(events[0][1], events[1][1]);
  assert.deepEqual(events.map(event => event[0]), ['reserve', 'reserve', 'chunk', 'complete']);
  await queue.start();
  assert.deepEqual(events.map(event => event[0]), ['reserve', 'reserve', 'chunk', 'complete', 'status', 'reserve', 'chunk', 'complete']);
  assert.ok(queue.items.every(item => item.phase === 'complete'));
});

it('keeps failed items pending and reconciles a lost cancellation acknowledgement', async () => {
  const { queue, events, fail } = queueFixture();
  queue.add([sizedFile('a'), sizedFile('b'), sizedFile('remove this')]);
  queue.remove(queue.items[2].key);
  fail.chunk = true;
  await queue.start();
  assert.match(queue.message, /Too many requests/i);
  assert.equal(events.filter(event => event[0] === 'reserve').length, 1);
  fail.validation = true;
  await queue.start();
  assert.match(queue.message, /Archive validation failed/);
  assert.equal(queue.items[0].phase, 'pending');
  fail.cancel = true;
  await queue.cancel(queue.items[0].key);
  assert.equal(queue.items[0].phase, 'pending');
  await queue.cancel(queue.items[0].key);
  assert.equal(queue.items[0].phase, 'cancelled');
  assert.equal(queue.items[1].phase, 'queued');
  fail.validation = false;
  await queue.start();
  assert.equal(queue.items[1].phase, 'complete');
});

it('provides a multiple-file picker, a visible add control, and per-item access settings', () => {
  const html = readFileSync('views/uploads.hbs', 'utf8');
  assert.match(html, /type="file"[^>]*multiple/);
  assert.match(html, /aria-label="Add files"[^>]*>\+<\/button>/);
  assert.match(html, /<template[^>]*id="upload-queue-row"/);
  assert.match(html, /data-field="visibility"/);
});

it('reconciles an accepted chunk after disconnect and stops on session revocation', async () => {
  const { queue, events, fail } = queueFixture();
  queue.add([sizedFile('first'), sizedFile('second')]);
  fail.chunkAck = true;
  await queue.start();
  assert.equal(queue.items[0].acknowledged, 0);
  assert.equal(queue.items[1].phase, 'queued');
  const realStatus = queue.api.status;
  queue.api.status = async () => { throw Error('The current login is no longer authorized'); };
  await queue.start();
  assert.match(queue.message, /no longer authorized/);
  assert.equal(events.filter(event => event[0] === 'reserve').length, 1);
  queue.api.status = realStatus;
  await queue.start();
  assert.equal(events.filter(event => event[0] === 'chunk' && event[1] === queue.items[0].reservationId).length, 1);
  assert.ok(queue.items.every(item => item.phase === 'complete'));
});

it('uses the retained key to cancel when the intent receipt was lost', async () => {
  const { queue, events, fail } = queueFixture();
  queue.add([sizedFile('first')]);
  fail.reserve = true;
  await queue.start();
  assert.equal(queue.items[0].reservationId, undefined);
  await queue.cancel(queue.items[0].key);
  assert.deepEqual(events.map(event => event[0]), ['reserve', 'status', 'cancel']);
  assert.equal(queue.items[0].phase, 'cancelled');
});

it('prevents a stale tab from starting a queue changed by another tab', async () => {
  const initial = queueFixture();
  initial.queue.add([sizedFile('first')]);
  const reopened = queueFixture(initial.shared);
  reopened.queue.add([sizedFile('next')]);
  await initial.queue.start();
  assert.match(initial.queue.message, /changed in another tab/i);
  assert.equal(initial.events.length, 0);
});
