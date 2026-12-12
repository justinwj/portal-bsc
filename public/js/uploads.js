'use strict';
const form = document.getElementById('upload-form');
let running = false;
let attempt;
let refreshSingleLogin = false;

function needsUploadSignIn(error) {
  return error?.statusCode === 401 || ['INVALID_CSRF', 'TRANSFER_AUTH_REQUIRED'].includes(error?.code);
}

async function refreshSingleUploadHeaders(headers) {
  if (!refreshSingleLogin) return;
  const context = await uploadResponse(await fetch('/uploads/session', { cache: 'no-store', redirect: 'error' }));
  if (context.ownerId !== form.dataset.owner) throw new Error('Sign in as the original account before continuing this upload.');
  headers['x-csrf-token'] = context.csrfToken;
  form.elements._csrf.value = context.csrfToken;
  refreshSingleLogin = false;
}

function singleUploadError(error) {
  if (!needsUploadSignIn(error)) return error?.message || 'Upload did not complete.';
  refreshSingleLogin = true;
  const link = document.getElementById('queue-sign-in');
  if (link) link.hidden = false;
  return 'Sign in again as the original account in a new tab, then return here to continue the upload.';
}

let paused = false;
const pause = document.getElementById('upload-pause');
const cancel = document.getElementById('upload-cancel');
pause?.addEventListener('click', () => { paused = true; });

function resumableSelected(file) {
  return file.size >= 1000000000 || form.elements.resumable?.checked;
}

function selectedUpload() {
  const file = form.elements.file.files[0];
  if (!file) throw new Error('Choose a file.');
  const headers = { 'x-csrf-token': form.elements._csrf.value };
  const metadata = { originalFilename: file.name, title: form.elements.title.value,
    description: form.elements.description.value, sizeBytes: String(file.size), visibility: form.elements.visibility.value,
    ...(form.elements.projectId?.value ? { projectId: form.elements.projectId.value } : {}) };
  return { file, headers, metadata };
}

async function resumeKey(file, metadata) {
  const encoded = new TextEncoder().encode(JSON.stringify([metadata, file.lastModified]));
  const fingerprint = await crypto.subtle.digest('SHA-256', encoded);
  return 'portal-upload:' + form.dataset.owner + ':' + Array.from(new Uint8Array(fingerprint), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function resumableTransfer(file, metadata, headers, status, cancelling = false) {
  const key = await resumeKey(file, metadata);
  const previous = localStorage.getItem(key);
  if (cancelling && !previous) throw new Error('No previous transfer for this selection.');
  const idempotencyKey = previous || crypto.randomUUID();
  localStorage.setItem(key, idempotencyKey);
  status.textContent = 'Checking reserved storage?';
  const reservation = await uploadResponse(await fetch('/uploads/intents', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ ...metadata, idempotencyKey, protocol: 'chunks-v1' }),
  }));
  const endpoint = '/uploads/' + encodeURIComponent(reservation.id);
  if (reservation.state === 'committed') {
    localStorage.removeItem(key);
    location.assign('/files/' + encodeURIComponent(reservation.id));
    return;
  }
  if (reservation.state === 'aborted' && !cancelling) {
    localStorage.removeItem(key);
    throw new Error('The previous transfer was cancelled. Submit again to start a new transfer.');
  }
  if (cancelling) {
    const outcome = await uploadResponse(await fetch(endpoint, { method: 'DELETE', headers }));
    if (outcome?.id !== reservation.id || outcome.state !== 'aborted') throw new Error('Could not verify cancellation. Check it again.');
    localStorage.removeItem(key);
    status.textContent = 'Cancelled \u2014 storage released';
    return;
  }
  const { sha256 } = await import('/uploads/hash/sha2.js');
  const hash = sha256.create();
  let acknowledged = reservation.offset;
  const chunkBytes = reservation.chunkBytes;
  if (!Number.isSafeInteger(acknowledged) || acknowledged < 0 || acknowledged > file.size
    || !Number.isSafeInteger(chunkBytes) || chunkBytes < 16 * 1024 * 1024 || chunkBytes > 64 * 1024 * 1024) {
    throw new Error('Invalid upload status.');
  }
  const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  for (let position = 0; position < file.size && !paused; position += chunkBytes) {
    const end = Math.min(position + chunkBytes, file.size);
    status.textContent = end <= acknowledged
      ? 'Rechecking local file for resume? ' + position + ' bytes read.'
      : 'Uploading? ' + acknowledged + ' of ' + file.size + ' bytes confirmed.';
    const blob = file.slice(position, end);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    hash.update(bytes);
    if (position >= acknowledged && !paused) {
      const result = await uploadResponse(await fetch(endpoint + '/chunks/' + position, {
        method: 'PUT', headers: { ...headers, 'content-type': 'application/octet-stream', 'x-chunk-sha256': hex(sha256(bytes)) },
        body: blob,
      }));
      if (result.offset !== end) throw new Error('The server offset changed. Submit again to check progress.');
      acknowledged = end;
    }
  }
  if (paused) {
    status.textContent = 'Paused at ' + acknowledged + ' confirmed bytes. Submit again to resume.';
    return;
  }
  status.textContent = 'Verifying and publishing the file?';
  await uploadResponse(await fetch(endpoint + '/complete', {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ sha256: hex(hash.digest()) }),
  }));
  localStorage.removeItem(key);
  location.assign('/files/' + encodeURIComponent(reservation.id));
}

cancel?.addEventListener('click', async () => {
  if (running || !window.confirm('Cancel this reservation and remove its incomplete bytes?')) return;
  const status = document.getElementById('upload-status');
  running = true;
  try {
    const { file, metadata, headers } = selectedUpload();
    await refreshSingleUploadHeaders(headers);
    await resumableTransfer(file, metadata, headers, status, true);
  } catch (error) {
    status.textContent = singleUploadError(error);
  } finally {
    running = false;
  }
});
async function uploadResponse(response) {
  if (response.status === 429) throw new Error('Too many requests. Wait before retrying, then check the previous upload status before starting another file.');
  let body;
  try { body = await response.json(); }
  catch { throw new Error('Upload service returned an unexpected response. Check the previous upload status before retrying.'); }
  if (!response.ok) {
    const error = new Error(body?.message || 'Upload request did not complete. Inspect its status before retrying.');
    if (body?.statusCode === response.status) {
      error.statusCode = response.status;
      error.code = body.code;
    }
    throw error;
  }
  return body;
}
form?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (running) return;
  running = true;
  const status = document.getElementById('upload-status');
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const { file, metadata, headers } = selectedUpload();
    await refreshSingleUploadHeaders(headers);
    if (resumableSelected(file)) {
      paused = false;
      await resumableTransfer(file, metadata, headers, status);
      return;
    }
    const fingerprint = JSON.stringify([metadata, file.lastModified]);
    if (!attempt || attempt.fingerprint !== fingerprint) attempt = { fingerprint, key: crypto.randomUUID() };
    let reservation;
    if (attempt.id) {
      status.textContent = 'Checking the previous upload outcome…';
      reservation = await uploadResponse(await fetch(`/uploads/${encodeURIComponent(attempt.id)}`, { headers }));
    } else {
      status.textContent = 'Reserving storage…';
      reservation = await uploadResponse(await fetch('/uploads/intents', { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ ...metadata, idempotencyKey: attempt.key }) }));
      attempt.id = reservation.id;
    }
    if (reservation.state === 'committed') {
      location.assign(`/files/${encodeURIComponent(reservation.id)}`);
      return;
    }
    if (reservation.state === 'aborted') {
      attempt = undefined;
      throw new Error('The previous upload was aborted and cleaned. Submit again to begin a fresh upload.');
    }
    if (reservation.state !== 'reserved') throw new Error('The previous upload is still processing or needs recovery. Check again before starting another upload.');
    status.textContent = 'Uploading and finalizing…';
    const result = await fetch(`/uploads/${encodeURIComponent(reservation.id)}/content`, { method: 'PUT', headers: { ...headers, 'content-type': 'application/octet-stream' }, body: file });
    const outcome = await uploadResponse(result);
    location.assign(`/files/${encodeURIComponent(outcome.id)}`);
  } catch (error) {
    status.textContent = singleUploadError(error);
  } finally {
    running = false;
    button.disabled = false;
  }
});
