'use strict';

function mountUploadQueue(element) {
  const finder = id => document.getElementById(id);
  const picker = finder('queue-files'), add = finder('queue-add'), pause = finder('queue-pause');
  const start = finder('queue-start'), status = finder('queue-status'), progress = finder('queue-progress');
  const summary = finder('queue-summary'), list = finder('queue-rows'), template = finder('upload-queue-row');
  const single = finder('single-upload-controls'), signIn = finder('queue-sign-in');
  const owner = element.dataset.owner, storageKey = 'portal-upload-queue:v1:' + owner;
  let csrf = element.elements._csrf.value, expiresAt = 0, preparation = false;
  const formatter = new Intl.NumberFormat();
  const rows = new Map();
  let hasher;
  let queue;

  const endpoint = id => '/uploads/' + encodeURIComponent(id);
  const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const digestBytes = async bytes => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  async function request(url, method, content, headers = {}) {
    try {
      const response = await fetch(url, { method, cache: 'no-store', redirect: 'error',
        headers: { 'x-csrf-token': csrf, ...headers }, ...(content === undefined ? {} : { body: content }) });
      const data = await uploadResponse(response);
      const deadline = Number(response.headers.get('X-Portal-Session-Expires'));
      if (deadline > 0) expiresAt = deadline;
      return data;
    } catch (error) {
      if (!needsUploadSignIn(error)) throw error;
      signIn.hidden = false;
      queue.verified.clear();
      throw new Error('Sign in again as the original account in a new tab, then return here and continue the queue.');
    }
  }
  const json = (url, data) => request(url, 'POST', JSON.stringify(data), { 'content-type': 'application/json' });

  async function fingerprint(file, paused, report) {
    if (file.size >= 1024 * 1024 * 1024 || expiresAt - Date.now() < 30 * 60_000) {
      const status = await request('/uploads/session/prepare', 'POST');
      expiresAt = status.expiresAt;
      preparation ||= expiresAt - Date.now() > 60 * 60_000;
    }
    hasher ??= import('/uploads/hash/sha2.js').catch(async () => {
      hasher = undefined;
      await request('/uploads/session', 'GET');
      throw new Error('File verification could not load. Reload Upload and reselect the original file.');
    });
    const { sha256 } = await hasher;
    const hash = sha256.create();
    const block = 4 * 1024 * 1024;
    let nextReport = performance.now();
    for (let i = 0; i < file.size; i += block) {
      if (paused()) return;
      const end = Math.min(i + block, file.size);
      hash.update(new Uint8Array(await file.slice(i, end).arrayBuffer()));
      if (end === file.size || performance.now() >= nextReport) {
        report(end);
        nextReport = performance.now() + 250;
      }
    }
    return hex(hash.digest());
  }

  async function authenticated(action) {
    const context = await request('/uploads/session', 'GET');
    if (context.ownerId !== owner) {
      signIn.hidden = false;
      queue.verified.clear();
      throw new Error('Sign in as the original account before continuing this queue.');
    }
    csrf = context.csrfToken;
    expiresAt = context.expiresAt;
    element.elements._csrf.value = csrf;
    signIn.hidden = true;
    try {
      await action();
    } finally {
      if (preparation && signIn.hidden) {
        // The server caps the preparation window even when a browser cannot end it.
        await request('/uploads/session/end', 'POST').catch(() => {});
      }
      preparation = false;
    }
  }

  async function locked(action) {
    if (running) throw new Error('Finish the single-file operation before running the queue.');
    if (!navigator.locks) return authenticated(action);
    return navigator.locks.request(storageKey, { ifAvailable: true }, lock => {
      if (!lock) throw new Error('This queue is already running in another tab.');
      return authenticated(action);
    });
  }

  function attempt(action) {
    try {
      action();
    } catch (error) {
      queue.note(error.message);
    }
  }

  function createRow(item) {
    const node = template.content.firstElementChild.cloneNode(true);
    const get = selector => node.querySelector(selector);
    get('[data-name]').textContent = item.metadata.originalFilename;
    const fields = [...node.querySelectorAll('[data-field]')];
    for (const field of fields) {
      const name = field.dataset.field;
      field.value = item.metadata[name];
      field.addEventListener('change', () => attempt(() => queue.edit(item.key, { [name]: field.value })));
    }
    const attach = get('[data-attach]'), remove = get('[data-remove]'), cancel = get('[data-cancel]');
    attach.addEventListener('change', () => attempt(() => {
      const file = attach.files[0];
      if (file) queue.attach(item.key, file);
      attach.value = '';
    }));
    remove.addEventListener('click', () => attempt(() => queue.remove(item.key)));
    cancel.addEventListener('click', () => attempt(() => {
      if (window.confirm('Cancel this queued upload?')) void queue.cancel(item.key);
    }));
    list.append(node);
    return { node, fields, attach, remove, cancel, reselect: get('[data-reselect]'),
      state: get('[data-state]'), fileProgress: get('[data-acknowledged]'), link: get('[data-link]') };
  }

  function render() {
    const keys = new Set(queue.items.map(item => item.key));
    for (const [key, row] of rows) {
      if (!keys.has(key)) { row.node.remove(); rows.delete(key); }
    }
    let acknowledged = 0n, size = 0n, finished = 0;
    const activeItems = queue.items.filter(item => item.phase !== 'complete' && item.phase !== 'cancelled');
    for (const item of queue.items) {
      let row = rows.get(item.key);
      if (!row) { row = createRow(item); rows.set(item.key, row); }
      const complete = item.phase === 'complete', cancelled = item.phase === 'cancelled';
      const total = Number(item.metadata.sizeBytes);
      if (!cancelled) { acknowledged += BigInt(item.acknowledged); size += BigInt(total); }
      if (complete) finished++;
      row.fileProgress.textContent = formatter.format(item.acknowledged) + ' of ' + formatter.format(total) + ' bytes acknowledged';
      const issue = queue.issues.get(item.key);
      const highlight = queue.active === item.key && queue.transferring && !queue.paused
        && !complete && !cancelled && !issue;
      row.fileProgress.classList.toggle('upload-acknowledgement-active', highlight);
      if (issue) row.state.textContent = issue;
      else if (complete) row.state.textContent = 'Completed';
      else if (cancelled) row.state.textContent = item.reservationId ? 'Cancelled \u2014 storage released' : 'Cancelled locally';
      else if (queue.cancelRequested === item.key) row.state.textContent = 'Cancelling after the current operation';
      else if (queue.active === item.key) row.state.textContent = 'Processing';
      else if (!queue.files.has(item.key)) row.state.textContent = 'Reselect file';
      else row.state.textContent = item.phase === 'pending' ? 'Ready to resume' : 'Queued';
      for (const field of row.fields) field.disabled = queue.busy || item.phase !== 'queued';
      row.reselect.hidden = complete || cancelled || queue.files.has(item.key);
      row.attach.disabled = queue.busy;
      row.remove.hidden = item.phase === 'pending';
      row.remove.textContent = complete ? 'Clear completed item' : cancelled ? 'Clear cancelled item' : 'Remove unstarted file';
      row.remove.disabled = queue.busy;
      row.cancel.hidden = item.phase !== 'pending';
      row.cancel.disabled = !queue.canCancel(item);
      row.link.hidden = !complete;
      if (complete) row.link.href = '/files/' + encodeURIComponent(item.reservationId);
    }
    picker.disabled = add.disabled = queue.busy;
    start.disabled = queue.busy || !activeItems.length;
    start.textContent = activeItems.some(item => item.phase === 'pending') ? 'Resume queue' : 'Start queue';
    single.disabled = queue.busy;
    pause.disabled = !queue.busy || queue.paused;
    progress.value = size === 0n ? (finished ? 100 : 0) : Number(acknowledged * 10_000n / size) / 100;
    summary.textContent = formatter.format(finished) + ' completed. ' + formatter.format(acknowledged)
      + ' of ' + formatter.format(size) + ' bytes acknowledged';
    status.textContent = queue.message;
  }

  queue = new UploadQueue({
    id: () => crypto.randomUUID(),
    fingerprint,
    read: () => localStorage.getItem(storageKey),
    write: value => localStorage.setItem(storageKey, value),
    update: render,
    lock: locked,
    api: {
      reservationId: async key => 'upload-' + await digestBytes(new TextEncoder().encode(owner + '\0' + key)),
      async reserve(data, key) {
        try {
          return await json('/uploads/intents', { ...data, idempotencyKey: key, protocol: 'chunks-v1' });
        } catch (error) {
          if ([400, 409, 413].includes(error.statusCode)) error.rejectedReservationStatus = error.statusCode;
          throw error;
        }
      },
      status: (id, { reservationKey } = {}) => request(endpoint(id), 'GET', undefined,
        reservationKey ? { 'x-upload-key': reservationKey } : {}),
      async chunk(id, offset, blob) {
        const digest = await digestBytes(await blob.arrayBuffer());
        return request(endpoint(id) + '/chunks/' + offset, 'PUT', blob,
          { 'content-type': 'application/octet-stream', 'x-chunk-sha256': digest });
      },
      complete: (id, sha256) => json(endpoint(id) + '/complete', { sha256 }),
      cancel: id => request(endpoint(id), 'DELETE'),
    },
  });

  add.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const files = [...picker.files];
    if (files.length) attempt(() => queue.add(files, element.dataset.project || ''));
    picker.value = '';
  });
  element.addEventListener('submit', event => {
    event.preventDefault();
    if (queue.busy || !element.reportValidity()) return;
    attempt(() => {
      for (const item of queue.items) {
        if (item.phase === 'queued') {
          const fields = rows.get(item.key).fields;
          queue.edit(item.key, Object.fromEntries(fields.map(field => [field.dataset.field, field.value])));
        }
      }
      void queue.start();
    });
  });
  pause.addEventListener('click', () => queue.pause());
  window.addEventListener('storage', event => {
    if (event.key === storageKey || event.key === null) queue.note('The queue changed in another tab. Reload before continuing.');
  });
  render();
}

const uploadQueueForm = document.getElementById('upload-queue-form');
if (uploadQueueForm) {
  try {
    mountUploadQueue(uploadQueueForm);
  } catch {
    document.getElementById('queue-status').textContent =
      'Saved queue metadata or browser storage is unavailable. Use Pending uploads to recover unfinished reservations.';
  }
}
