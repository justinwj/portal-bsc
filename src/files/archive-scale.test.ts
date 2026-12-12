import assert from 'node:assert/strict';
import { mkdtemp, open, rm } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { writeGeneratedZip, zip64Footer } from '../../test/fixtures/generated-zip';
import { validateUploadContent } from './upload-types';

async function fixture(t: TestContext, count: number, nameBytes?: number, reverseDirectory?: boolean) {
  const directory = await mkdtemp(join(tmpdir(), 'portal-zip-scale-'));
  const path = join(directory, 'fixture.zip');
  const { size, centralBytes } = await writeGeneratedZip(path, count, nameBytes, reverseDirectory);
  const handle = await open(path, 'r');
  t.after(async () => {
    await handle.close();
    await rm(directory, { recursive: true, force: true });
  });
  return { handle, size, centralBytes };
}

for (const count of [10_000, 10_001, 65_535, 65_536]) {
  it('accepts a single-volume project ZIP64 with ' + count + ' actual entries', async t => {
    const { handle, size } = await fixture(t, count);
    assert.equal(await validateUploadContent(handle, size, 'project.zip'), 'application/octet-stream');
  });
}

it('accepts a project ZIP directory above 8 MiB without expanding Office limits', async t => {
  const { handle, size, centralBytes } = await fixture(t, 10_000, 900);
  assert.ok(centralBytes > 8 * 1024 * 1024);
  assert.equal(await validateUploadContent(handle, size, 'project.zip'), 'application/octet-stream');
  await assert.rejects(validateUploadContent(handle, size, 'project.docx'), /content does not match/);
});

it('bounds read sizes and read operations on an ordinary engineering directory', async t => {
  const { handle, size } = await fixture(t, 10_000);
  let largest = 0, reads = 0;
  const measured = {
    async read(buffer: Buffer, offset: number, length: number, position: number) {
      largest = Math.max(largest, length);
      reads++;
      return handle.read(buffer, offset, length, position);
    },
  } as FileHandle;
  await validateUploadContent(measured, size, 'project.zip');
  assert.ok(largest <= 256 * 1024, 'Largest read was ' + largest);
  assert.ok(reads < 150, 'Read operations were ' + reads);
});

it('rejects over-limit, contradictory and truncated million-entry declarations', async () => {
  const excessive = zip64Footer(1_000_001, 0, 0);
  const truncated = zip64Footer(1_000_000, 0, 0);
  const contradictory = zip64Footer(1_000_000, 0, 0);
  contradictory.writeUInt16LE(5, 84);
  contradictory.writeUInt16LE(5, 86);
  for (const footer of [excessive, truncated, contradictory]) {
    let reads = 0;
    const handle = {
      async read(buffer: Buffer, offset: number, length: number, position: number) {
        reads++;
        return { bytesRead: footer.copy(buffer, offset, position, position + length), buffer };
      },
    } as FileHandle;
    await assert.rejects(validateUploadContent(handle, footer.length, 'project.zip'), /content does not match/);
    assert.ok(reads <= 5);
  }
});

it('validates reversed local order and keeps metadata reads bounded', async t => {
  const { inspectProjectZip } = await import('./archive-validation');
  const { handle, size } = await fixture(t, 10_001, 96, true);
  const result = await inspectProjectZip(handle, size);
  assert.equal(result.count, 10_001);
  assert.ok(result.readOperations < 200, 'Reverse directory reads: ' + result.readOperations);
});

it('aborts cooperatively during metadata validation and leaves the borrowed file handle open', async t => {
  const { inspectProjectZip } = await import('./archive-validation');
  const { handle, size } = await fixture(t, 65_536);
  const controller = new AbortController();
  let reads = 0;
  const interruptible = {
    async read(buffer: Buffer, offset: number, length: number, position: number) {
      if (++reads === 4) setImmediate(() => controller.abort());
      return handle.read(buffer, offset, length, position);
    },
  } as FileHandle;
  await assert.rejects(inspectProjectZip(interruptible, size, controller.signal), { name: 'AbortError' });
  assert.ok(reads < 10);
  assert.equal((await handle.stat()).size, size);
});

it('detects file-as-parent conflicts despite punctuation and preserves NFC equality', async t => {
  const { projectZip } = await import('../../test/fixtures/documents');
  const directory = await mkdtemp(join(tmpdir(), 'portal-zip-path-index-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const names of [['a', 'a-', 'a/file'], ['cafe\u0301/model', 'CAF?/model'], ['a', 'a/'], ['a/file', 'A\\file']]) {
    const path = join(directory, 'conflict.zip');
    const data = projectZip(names.map(name => [name, 'x']));
    const handle = await open(path, 'w+');
    try {
      await handle.writeFile(data);
      await assert.rejects(validateUploadContent(handle, data.length, 'project.zip'), /content does not match/);
    } finally {
      await handle.close();
    }
  }
});

it('checks the upper entry boundary before allocating for a plausible central directory', async () => {
  const { inspectProjectZip } = await import('./archive-validation');
  const count = 1_000_001, length = count * 47;
  const footer = zip64Footer(count, 0, length);
  let requests = 0;
  const size = length + footer.length;
  const virtual = {
    async read(buffer: Buffer, offset: number, bytes: number, position: number) {
      requests++;
      assert.equal(position, size - 65_557, 'A declaration above the limit must not read central rows');
      buffer.fill(0, offset, offset + bytes);
      footer.copy(buffer, offset + length - position);
      return { bytesRead: bytes, buffer };
    },
  } as FileHandle;
  await assert.rejects(inspectProjectZip(virtual, size), /Unsupported ZIP directory/);
  assert.equal(requests, 1);
});

it('stops a plausible million-entry declaration at the first malformed directory record', async () => {
  const { inspectProjectZip } = await import('./archive-validation');
  const directoryLength = 47_000_000;
  const footer = zip64Footer(1_000_000, 0, directoryLength);
  let bytesRead = 0;
  const handle = {
    async read(buffer: Buffer, offset: number, length: number, position: number) {
      bytesRead += length;
      buffer.fill(0, offset, offset + length);
      const start = Math.max(position, directoryLength);
      if (start < position + length) {
        footer.copy(buffer, offset + start - position, start - directoryLength,
          Math.min(footer.length, position + length - directoryLength));
      }
      return { bytesRead: length, buffer };
    },
  } as FileHandle;
  await assert.rejects(inspectProjectZip(handle, directoryLength + footer.length), /Invalid central entry/);
  assert.ok(bytesRead < 350_000);
});

it('rejects non-placeholder local sizes that contradict a valid data descriptor', async t => {
  const { projectZip } = await import('../../test/fixtures/documents');
  const dir = await mkdtemp(join(tmpdir(), 'portal-zip-descriptor-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = projectZip([['photo.tif', 'opaque data']], { descriptor: true });
  bytes.writeUInt32LE(9, 22);
  const handle = await open(join(dir, 'fixture.zip'), 'w+');
  try {
    await handle.writeFile(bytes);
    await assert.rejects(validateUploadContent(handle, bytes.length, 'project.zip'), /content does not match/);
  } finally {
    await handle.close();
  }
});
