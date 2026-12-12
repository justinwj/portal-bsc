'use strict';

const queueUploadId = /^upload-[a-f0-9]{64}$/;
const queueItemKey = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const queueDigest = /^[a-f0-9]{64}$/;
const queueVisibility = ['all-members', 'selected-members', 'private'];

function restoreUploadQueue(raw) {
  if (!raw) return [];
  const items = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error('The saved upload queue could not be read.');
  const keys = new Set();
  for (const item of items) {
    if (!item || !queueItemKey.test(item.key) || keys.has(item.key)
      || !['queued', 'pending', 'complete', 'cancelled'].includes(item.phase)
      || !item.metadata || typeof item.metadata.originalFilename !== 'string' || typeof item.metadata.title !== 'string'
      || typeof item.metadata.description !== 'string' || !queueVisibility.includes(item.metadata.visibility)
      || !['', 'invsys'].includes(item.metadata.projectId) || !/^(0|[1-9]\d*)$/.test(item.metadata.sizeBytes)
      || !Number.isSafeInteger(Number(item.metadata.sizeBytes)) || !Number.isSafeInteger(item.acknowledged)
      || item.acknowledged < 0 || item.acknowledged > Number(item.metadata.sizeBytes)
      || (item.digest !== undefined && !queueDigest.test(item.digest))
      || (item.reservationId !== undefined && !queueUploadId.test(item.reservationId))
      || (item.phase === 'pending' && !item.digest)
      || (item.phase === 'complete' && !item.reservationId)) {
      throw new Error('The saved upload queue could not be read.');
    }
    keys.add(item.key);
  }
  return items;
}

class UploadQueue {
  constructor({ id, fingerprint, read, write, api, update = () => {}, lock = action => action() }) {
    Object.assign(this, { id, fingerprint, read, write, api, update, lock });
    this.saved = read() || '';
    this.items = restoreUploadQueue(this.saved);
    this.files = new Map();
    this.verified = new Set();
    this.issues = new Map();
    this.busy = false;
    this.paused = false;
    this.active = undefined;
    this.transferring = false;
    this.cancelRequested = undefined;
    this.message = '';
  }

  checkStorage() {
    if ((this.read() || '') !== this.saved) throw new Error('The queue changed in another tab. Reload before continuing.');
  }

  persist() {
    this.checkStorage();
    const saved = JSON.stringify(this.items);
    this.write(saved);
    this.saved = saved;
    this.update();
  }

  changeableItem(key) {
    if (this.busy) throw new Error('Pause the queue before changing items.');
    this.checkStorage();
    const item = this.items.find(candidate => candidate.key === key);
    if (!item) throw new Error('Queue item not found.');
    return item;
  }

  add(files, projectId = '') {
    if (this.busy) throw new Error('Pause the queue before adding files.');
    this.checkStorage();
    const additions = [];
    for (const file of files) {
      if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error('Unsupported file size.');
      const item = {
        key: this.id(), phase: 'queued', acknowledged: 0,
        metadata: { originalFilename: file.name, sizeBytes: String(file.size),
          title: file.name.slice(0, 200), description: '', projectId, visibility: 'all-members' },
      };
      additions.push([item, file]);
    }
    for (const [item, file] of additions) {
      this.items.push(item);
      this.files.set(item.key, file);
    }
    this.persist();
  }

  edit(key, patch) {
    const item = this.changeableItem(key);
    if (item.phase !== 'queued') throw new Error('This reservation already has saved access settings.');
    if (Object.entries(patch).every(([name, value]) => item.metadata[name] === value)) return;
    Object.assign(item.metadata, patch);
    this.persist();
  }

  attach(key, file) {
    const item = this.changeableItem(key);
    if (file.name !== item.metadata.originalFilename || String(file.size) !== item.metadata.sizeBytes) {
      throw new Error('Reselect a file with the original filename and exact size.');
    }
    this.files.set(key, file);
    this.verified.delete(key);
    this.issues.delete(key);
    this.update();
  }

  remove(key) {
    const item = this.changeableItem(key);
    if (item.phase === 'pending') throw new Error('Confirm cancellation before removing this reservation.');
    this.items.splice(this.items.indexOf(item), 1);
    this.files.delete(key);
    this.verified.delete(key);
    this.issues.delete(key);
    this.persist();
  }

  note(message) {
    this.message = message;
    this.update();
  }

  pause() {
    this.paused = true;
    this.note('Pausing after the current operation.');
  }

  async exclusive(action) {
    if (this.busy) return;
    this.busy = true;
    this.paused = false;
    this.update();
    try {
      await this.lock(async () => {
        this.checkStorage();
        await action();
      });
    } catch (error) {
      const message = error?.message || 'The upload outcome could not be verified. Resume to check its status.';
      if (this.active) this.issues.set(this.active, message);
      this.note(message);
    } finally {
      this.busy = false;
      this.active = undefined;
      this.cancelRequested = undefined;
      this.update();
    }
  }

  start() {
    return this.exclusive(async () => {
      for (const item of this.items) {
        if (item.phase === 'complete' || item.phase === 'cancelled') continue;
        if (this.paused) break;
        this.active = item.key;
        this.issues.delete(item.key);
        this.transferring = true;
        try {
          await this.transfer(item);
        } catch (error) {
          if (this.cancelRequested !== item.key) throw error;
        } finally {
          this.transferring = false;
        }
        if (this.cancelRequested === item.key) {
          await this.cancelReservation(item);
          return;
        }
      }
      this.note(this.paused ? 'Queue paused. Resume to continue.' : 'Queue complete.');
    });
  }

  record(item, status) {
    if (!status || !queueUploadId.test(status.id) || (item.reservationId && item.reservationId !== status.id)) {
      throw new Error('The upload service returned an unexpected reservation identity.');
    }
    if (status.state === 'aborted') {
      item.reservationId = status.id;
      item.phase = 'cancelled';
      item.acknowledged = 0;
    } else {
      const size = Number(item.metadata.sizeBytes);
      const { offset, chunkBytes, protocol, state } = status;
      if (!['reserved', 'receiving', 'committed'].includes(state) || protocol !== 'chunks-v1'
        || !Number.isSafeInteger(offset) || offset < item.acknowledged || offset > size
        || !Number.isSafeInteger(chunkBytes) || chunkBytes < 16 * 1024 * 1024 || chunkBytes > 64 * 1024 * 1024
        || (offset !== size && offset % chunkBytes !== 0) || (state === 'committed' && offset !== size)) {
        throw new Error('Could not verify the upload state. Resume to check it again.');
      }
      item.reservationId = status.id;
      item.acknowledged = offset;
      item.phase = state === 'committed' ? 'complete' : 'pending';
    }
    if (item.phase === 'complete' || item.phase === 'cancelled') {
      this.files.delete(item.key);
      this.verified.delete(item.key);
    }
    this.persist();
  }

  async identify(item) {
    const file = this.files.get(item.key);
    if (!file) throw new Error('Reselect ' + item.metadata.originalFilename + ' to continue.');
    if (!this.verified.has(item.key)) {
      this.note('Verifying the local file for ' + item.metadata.originalFilename + '.');
      const digest = await this.fingerprint(file, () => this.paused, read => {
        this.note('Verifying ' + item.metadata.originalFilename + ' (' + read.toLocaleString() + ' of '
          + file.size.toLocaleString() + ' local bytes checked).');
      });
      if (this.paused) return;
      if (!queueDigest.test(digest) || (item.digest && digest !== item.digest)) {
        this.files.delete(item.key);
        throw new Error('The selected file does not match the saved SHA-256. Reselect the original file.');
      }
      item.digest = digest;
      this.verified.add(item.key);
    }
    return file;
  }

  async transfer(item) {
    let status;
    if (item.reservationId) {
      this.note('Checking the saved upload status.');
      status = await this.api.status(item.reservationId);
      this.record(item, status);
      if (item.phase === 'complete') return;
      if (item.phase === 'cancelled') throw new Error('The previous upload was cancelled. Resume to continue the queue.');
    }
    const file = await this.identify(item);
    if (this.paused) return;
    if (!status) {
      const { projectId, ...fields } = item.metadata;
      const firstAttempt = item.phase === 'queued';
      item.phase = 'pending';
      this.persist(); // Recoverable identity is durable before the request starts.
      this.note('Reserving storage for ' + item.metadata.originalFilename + '.');
      try {
        status = await this.api.reserve({ ...fields, ...(projectId ? { projectId } : {}) }, item.key);
      } catch (error) {
        if (firstAttempt && [400, 409, 413].includes(error?.rejectedReservationStatus)) {
          item.phase = 'queued';
          this.persist();
        }
        throw error;
      }
      this.record(item, status);
      if (item.phase === 'complete') return;
      if (item.phase === 'cancelled') throw new Error('The previous upload was cancelled. Resume to continue the queue.');
    }
    const id = item.reservationId;
    this.note('Uploading ' + item.metadata.originalFilename + '.');
    while (item.acknowledged < file.size && !this.paused) {
      const offset = item.acknowledged;
      const end = Math.min(offset + status.chunkBytes, file.size);
      const next = await this.api.chunk(id, offset, file.slice(offset, end));
      if (next?.state === 'receiving' && next.offset !== end) {
        throw new Error('The acknowledged chunk offset changed. Resume to check the server status.');
      }
      if (next?.state !== 'receiving') throw new Error('Could not verify that the server accepted the chunk.');
      this.record(item, next);
    }
    if (this.paused) return;
    this.note('Verifying and publishing ' + item.metadata.originalFilename + '.');
    const complete = await this.api.complete(id, item.digest);
    if (complete?.state !== 'committed') throw new Error('Could not verify that the file was published.');
    this.record(item, complete);
  }

  canCancel(item) {
    return item.phase === 'pending' && (!this.busy || (this.transferring && this.active === item.key && !this.cancelRequested));
  }

  cancel(key) {
    if (this.busy) {
      const item = this.items.find(candidate => candidate.key === key);
      if (!item || !this.canCancel(item)) throw new Error('Wait for the current queue operation before cancelling this item.');
      this.checkStorage();
      this.cancelRequested = key;
      this.paused = true;
      this.note('Cancelling after the current operation.');
      return;
    }
    const item = this.changeableItem(key);
    if (!this.canCancel(item)) throw new Error('There is no pending reservation to cancel.');
    return this.exclusive(async () => {
      this.active = item.key;
      await this.cancelReservation(item);
    });
  }

  async cancelReservation(item) {
    this.issues.delete(item.key);
    if (item.phase === 'complete') {
      this.note('The file already completed.');
      return;
    }

    this.checkStorage();
    this.note('Checking the reservation before cancellation.');
    const id = item.reservationId ?? await this.api.reservationId(item.key);
    let status;
    try {
      status = await this.api.status(id, { reservationKey: item.reservationId ? undefined : item.key });
    } catch (error) {
      if (item.reservationId || error?.statusCode !== 404 || error.code !== 'UPLOAD_RESERVATION_ABSENT') throw error;
      item.phase = 'cancelled';
      this.files.delete(item.key);
      this.verified.delete(item.key);
      this.persist();
      this.note('Upload cancelled locally. No reservation was found.');
      return;
    }
    if (status?.id !== id) throw new Error('Could not verify the reservation to cancel.');
    if (['prepared', 'cleanup-pending', 'quarantined'].includes(status.state)) {
      // These states cannot accept more chunks but still retain the reservation.
      item.reservationId = id;
      this.persist();
    } else {
      this.record(item, status);
    }
    if (item.phase === 'pending') {
      let result;
      try {
        result = await this.api.cancel(id);
      } catch (error) {
        if (error?.statusCode !== 409) throw error;
        const current = await this.api.status(id);
        if (!['committed', 'aborted'].includes(current?.state)) throw error;
        result = current;
      }
      if (result?.id !== id || !['aborted', 'committed'].includes(result.state)) {
        throw new Error('Could not verify cancellation. Check it again.');
      }
      this.record(item, result);
    }
    this.note(item.phase === 'complete' ? 'The file already completed.' : 'Cancelled \u2014 storage released');
  }
}
