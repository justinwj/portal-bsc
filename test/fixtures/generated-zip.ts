import { open } from 'node:fs/promises';

export function zip64Footer(count: number, offset: number, length: number) {
  const footer = Buffer.alloc(98);
  footer.writeUInt32LE(0x06064b50);
  footer.writeBigUInt64LE(44n, 4);
  footer.writeUInt16LE(45, 12);
  footer.writeUInt16LE(45, 14);
  footer.writeBigUInt64LE(BigInt(count), 24);
  footer.writeBigUInt64LE(BigInt(count), 32);
  footer.writeBigUInt64LE(BigInt(length), 40);
  footer.writeBigUInt64LE(BigInt(offset), 48);
  footer.writeUInt32LE(0x07064b50, 56);
  footer.writeBigUInt64LE(BigInt(offset + length), 64);
  footer.writeUInt32LE(1, 72);
  footer.writeUInt32LE(0x06054b50, 76);
  footer.writeUInt16LE(Math.min(count, 0xffff), 84);
  footer.writeUInt16LE(Math.min(count, 0xffff), 86);
  footer.writeUInt32LE(length, 88);
  footer.writeUInt32LE(offset, 92);
  return footer;
}

/** Generates actual local and central records in batches. Members are empty Stored files. */
export async function writeGeneratedZip(path: string, count: number, nameBytes = 96, reverseDirectory = false) {
  const prefix = 'survey/textures/';
  const name = prefix + 'p'.repeat(nameBytes - prefix.length - 11) + '0000000.tif';
  if (Buffer.byteLength(name) !== nameBytes) throw Error('Invalid fixture name width');
  const handle = await open(path, 'wx', 0o600);
  const localSize = 30 + nameBytes, centralSize = 46 + nameBytes;
  try {
    for (const central of [false, true]) {
      const header = central ? 46 : 30;
      const row = Buffer.alloc(header + nameBytes);
      row.writeUInt32LE(central ? 0x02014b50 : 0x04034b50);
      row.writeUInt16LE(45, central ? 6 : 4);
      row.writeUInt16LE(nameBytes, central ? 28 : 26);
      row.write(name, header, 'ascii');
      const batchSize = Math.floor(1024 * 1024 / row.length);
      const batch = Buffer.alloc(batchSize * row.length);
      for (let first = 0; first < count; first += batchSize) {
        const rows = Math.min(batchSize, count - first);
        for (let i = 0; i < rows; i++) {
          const entry = central && reverseDirectory ? count - first - i - 1 : first + i;
          const start = i * row.length;
          row.copy(batch, start);
          batch.write(String(entry).padStart(7, '0'), start + header + nameBytes - 11, 7, 'ascii');
          if (central) batch.writeUInt32LE(localSize * entry, start + 42);
        }
        await handle.writeFile(batch.subarray(0, rows * row.length));
      }
    }
    await handle.writeFile(zip64Footer(count, count * localSize, count * centralSize));
  } finally {
    await handle.close();
  }
  return { size: count * (localSize + centralSize) + 98, centralBytes: count * centralSize };
}
