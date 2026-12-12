import { FileHandle } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { ArchivePathIndex, sortedIndices } from './archive-index';
export interface ArchiveEntry {
    name: string;
    method: number;
    compressed: number;
    uncompressed: number;
    local: number;
    data: number;
    end: number;
    directory: boolean;
}
function safeName(name: string) {
    const parts = name.endsWith('/') ? name.slice(0, -1).split('/') : name.split('/');
    if (!name || name.startsWith('/') || /[:\x00-\x1f\x7f<>"|?*]/.test(name) || parts.some(p => !p || p === '.' || p === '..' || p.trim() !== p || /[. ]$/.test(p) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p)))
        throw Error('Unsafe ZIP member name');
}
const sentinel = 0xffffffff;

function safe64(value: bigint) {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw Error('ZIP64 value exceeds exact addressing');
    return Number(value);
}

function extra(data: Buffer, name: string, values: number[]) {
    const required = values.filter(value => value === sentinel).length;
    let zip64: number[] | undefined;
    for (let p = 0; p < data.length;) {
        if (p + 4 > data.length)
            throw Error('Truncated ZIP extra');
        const id = data.readUInt16LE(p), n = data.readUInt16LE(p + 2);
        p += 4;
        if (p + n > data.length)
            throw Error('Invalid ZIP extra');
        if ([0x9901, 0x0017].includes(id)) throw Error('ZIP encryption is unsupported');
        if (id === 1) {
            if (zip64 || !required || n !== required * 8) throw Error('Invalid ZIP64 extra');
            zip64 = Array.from({ length: required }, (_, index) => safe64(data.readBigUInt64LE(p + index * 8)));
        }
        if (id === 0x7075) {
            if (n < 5 || data[p] !== 1)
                throw Error('Invalid Unicode path');
            const alternative = new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(p + 5, p + n));
            safeName(alternative.replace(/\\/g, '/'));
            if (alternative !== name)
                throw Error('Conflicting ZIP path override');
        }
        p += n;
    }
    if (required && !zip64) throw Error('Missing ZIP64 extra');
    let cursor = 0;
    return values.map(value => value === sentinel ? zip64![cursor++] : value);
}

const MiB = 1024 * 1024;
const packageLimits = { entries: 10_000, directory: 8 * MiB, metadata: 16 * MiB, names: 32 * MiB };
const projectLimits = { entries: 1_000_000, directory: 512 * MiB, metadata: 768 * MiB, names: 192 * MiB };
const physicalReadLimit = 1536 * MiB;
const readOperationLimit = 2_500_000;
const inspectionMilliseconds = 180_000;

class InspectionBudget {
    private readonly deadline = performance.now() + inspectionMilliseconds;
    readOperations = 0;
    bytesRead = 0;

    constructor(private readonly handle: FileHandle, private readonly signal?: AbortSignal) {}

    check = () => {
        this.signal?.throwIfAborted();
        if (performance.now() >= this.deadline) throw Error('ZIP inspection deadline exceeded');
    };

    async readInto(buffer: Buffer, length: number, position: number) {
        for (let offset = 0; offset < length;) {
            this.check();
            if (++this.readOperations > readOperationLimit || this.bytesRead + length - offset > physicalReadLimit) {
                throw Error('ZIP physical read budget exceeded');
            }
            const { bytesRead } = await this.handle.read(buffer, offset, length - offset, position + offset);
            if (!bytesRead) throw Error('Truncated ZIP metadata');
            this.bytesRead += bytesRead;
            offset += bytesRead;
        }
        return buffer.subarray(0, length);
    }

    read(length: number, position: number) {
        return this.readInto(Buffer.allocUnsafe(length), length, position);
    }
}

class ReadWindow {
    private readonly buffer: Buffer;
    private start = -1;
    private count = 0;

    constructor(private readonly budget: InspectionBudget, private readonly end: number, capacity: number,
        private readonly align = false) {
        this.buffer = Buffer.allocUnsafe(capacity);
    }

    find(position: number, length: number) {
        const offset = position - this.start;
        if (this.start >= 0 && offset >= 0 && offset + length <= this.count) {
            return this.buffer.subarray(offset, offset + length);
        }
    }

    async fill(position: number, length: number, prefetch = true) {
        if (!length) return this.buffer.subarray(0, 0);
        if (position < 0 || length > this.end - position || length > this.buffer.length) {
            throw Error('Metadata read exceeds ZIP boundaries');
        }
        const aligned = this.align && prefetch ? position % this.buffer.length : 0;
        const offset = aligned + length <= this.buffer.length ? aligned : 0;
        const start = position - offset;
        const count = prefetch ? Math.min(this.buffer.length, this.end - start) : length;
        await this.budget.readInto(this.buffer, count, start);
        this.start = start;
        this.count = count;
        return this.buffer.subarray(offset, offset + length);
    }
}

async function readDirectory(budget: InspectionBudget, size: number) {
    if (size < 22 || !Number.isSafeInteger(size)) throw Error('Invalid ZIP size');
    const tailSize = Math.min(size, 65557), tailStart = size - tailSize;
    const tail = await budget.read(tailSize, tailStart);
    let end = -1;
    for (let p = tail.length - 22; p >= 0; p--) {
        if (tail.readUInt32LE(p) === 0x06054b50 && p + 22 + tail.readUInt16LE(p + 20) === tail.length) {
            end = p;
            break;
        }
    }
    if (end < 0) throw Error('Missing ZIP directory');

    const classicEnd = tailStart + end;
    const diskCount = tail.readUInt16LE(end + 8);
    let count = tail.readUInt16LE(end + 10), length = tail.readUInt32LE(end + 12);
    let offset = tail.readUInt32LE(end + 16), directoryEnd = classicEnd;
    if (tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6) || diskCount !== count) {
        throw Error('Split ZIP archives are unsupported');
    }
    // The ZIP64 record can lie just outside the tail when the comment is long.
    function tailRecord(position: number, bytes: number) {
        return position >= tailStart ? tail.subarray(position - tailStart, position - tailStart + bytes)
            : budget.read(bytes, position);
    }

    if (classicEnd >= 20) {
        const locator = await tailRecord(classicEnd - 20, 20);
        if (locator.readUInt32LE(0) === 0x07064b50) {
            const position = safe64(locator.readBigUInt64LE(8));
            if (locator.readUInt32LE(4) || locator.readUInt32LE(16) !== 1 || position !== classicEnd - 76) {
                throw Error('Invalid or unsupported ZIP64 locator');
            }
            const record = await tailRecord(position, 56);
            if (record.readUInt32LE(0) !== 0x06064b50 || record.readBigUInt64LE(4) !== 44n
                || record.readUInt32LE(16) || record.readUInt32LE(20) || record.readBigUInt64LE(24) !== record.readBigUInt64LE(32)) {
                throw Error('Invalid or unsupported ZIP64 directory record');
            }
            const extendedCount = safe64(record.readBigUInt64LE(32)), extendedLength = safe64(record.readBigUInt64LE(40));
            const extendedOffset = safe64(record.readBigUInt64LE(48));
            if ((count !== 0xffff && count !== extendedCount) || (length !== sentinel && length !== extendedLength)
                || (offset !== sentinel && offset !== extendedOffset)) throw Error('Conflicting ZIP64 directory');
            count = extendedCount;
            length = extendedLength;
            offset = extendedOffset;
            directoryEnd = position;
        }
    }
    return { count, length, offset, directoryEnd };
}

// Metadata inspection only. Neither path reads, decodes or expands member payloads
// for validation. Local read-ahead may incidentally fetch small payload bytes.
async function scanArchive(h: FileHandle, size: number, limits: typeof projectLimits, signal?: AbortSignal,
    collect?: (entry: ArchiveEntry) => void) {
    const budget = new InspectionBudget(h, signal);
    const { count, length, offset, directoryEnd } = await readDirectory(budget, size);
    if (count > limits.entries || length > limits.directory || length < count * 46 || offset !== directoryEnd - length) {
        throw Error('Unsupported ZIP directory');
    }
    const central = new ReadWindow(budget, directoryEnd, 256 * 1024);
    const localWindow = new ReadWindow(budget, offset, 64 * 1024, true);
    const paths = new ArchivePathIndex(count, limits.names);
    const starts = new Float64Array(count), ends = new Float64Array(count);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let at = offset, metadata = length, expanded = 0n;
    let precedingEnd = 0, previousStart = 0, contiguous = true;
    function charge(bytes: number) {
        metadata += bytes;
        if (metadata > limits.metadata) throw Error('ZIP metadata inspection budget exceeded');
    }
    for (let i = 0; i < count; i++) {
        if (i % 2048 === 0) {
            budget.check();
            await setImmediate();
        }
        if (at + 46 > directoryEnd) throw Error('Truncated central entry');
        const fixed = central.find(at, 46) ?? await central.fill(at, 46);
        if (fixed.readUInt32LE(0) !== 0x02014b50) throw Error('Invalid central entry');
        const flags = fixed.readUInt16LE(8), method = fixed.readUInt16LE(10), crc = fixed.readUInt32LE(16);
        const compressed32 = fixed.readUInt32LE(20), uncompressed32 = fixed.readUInt32LE(24), local32 = fixed.readUInt32LE(42);
        const n = fixed.readUInt16LE(28), x = fixed.readUInt16LE(30), comment = fixed.readUInt16LE(32);
        const unix = (fixed.readUInt16LE(4) >>> 8) === 3, mode = (fixed.readUInt32LE(38) >>> 16) & 0xf000;
        if (flags & ~0x080e || ![0, 8].includes(method) || !n || n > 1024 || fixed.readUInt16LE(34)
            || 46 + n + x + comment > directoryEnd - at) throw Error('Unsupported ZIP entry');
        const fields = central.find(at + 46, n + x) ?? await central.fill(at + 46, n + x);
        const raw = fields.subarray(0, n);
        const originalName = flags & 0x800 ? decoder.decode(raw) : raw.toString('latin1');
        const name = originalName.replace(/\\/g, '/');
        safeName(name);
        let uncompressed = uncompressed32, compressed = compressed32, local = local32;
        if (x || uncompressed32 === sentinel || compressed32 === sentinel || local32 === sentinel) {
            [uncompressed, compressed, local] = extra(fields.subarray(n), originalName, [uncompressed32, compressed32, local32]);
        }
        expanded += BigInt(uncompressed);
        if (expanded > 1000000000000n || uncompressed > Math.max(1, compressed) * 1000) {
            throw Error('ZIP expands beyond the allowed size or ratio');
        }
        const directory = name.endsWith('/');
        if ((unix && ![0, 0x8000, 0x4000].includes(mode)) || (mode === 0x4000 && !directory) || (directory && uncompressed)) {
            throw Error('Special ZIP member');
        }
        paths.add(i, name, directory);

        // Prefetch only near small members. For large members seek directly to
        // bounded metadata so the structural pass does not rescan the payload.
        const prefetch = compressed <= 4096 && Math.abs(local - previousStart) <= 64 * 1024;
        previousStart = local;
        if (30 + n > offset - local) throw Error('Invalid local entry offset');
        charge(30 + n);
        const header = localWindow.find(local, 30 + n) ?? await localWindow.fill(local, 30 + n, prefetch);
        if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== flags || header.readUInt16LE(8) !== method
            || header.readUInt16LE(26) !== n) throw Error('Conflicting ZIP local header');
        if (!header.subarray(30).equals(raw)) throw Error('Conflicting ZIP names');
        const localCrc = header.readUInt32LE(14), localExtra = header.readUInt16LE(28);
        const localU32 = header.readUInt32LE(22), localC32 = header.readUInt32LE(18);
        const localFields = local + 30 + n;
        if (localExtra > offset - localFields || compressed > offset - localFields - localExtra) {
            throw Error('Truncated ZIP member');
        }
        const data = localFields + localExtra;
        let localUncompressed = localU32, localCompressed = localC32;
        if (localExtra) {
            charge(localExtra);
            const fields = localWindow.find(localFields, localExtra) ?? await localWindow.fill(localFields, localExtra, prefetch);
            [localUncompressed, localCompressed] = extra(fields, originalName, [localU32, localC32]);
        } else if (localU32 === sentinel || localC32 === sentinel) throw Error('Missing ZIP64 extra');
        const wide = localU32 === sentinel || localC32 === sentinel || uncompressed32 === sentinel || compressed32 === sentinel;
        if (method === 0 && compressed !== uncompressed) throw Error('Invalid stored member size');
        let memberEnd = data + compressed;
        if (flags & 8) {
            // Stream writers may use zero placeholders or the known values.
            // Nonzero fields must still agree with the authoritative descriptor.
            if ((localCrc && localCrc !== crc) || (localCompressed && localCompressed !== compressed)
                || (localUncompressed && localUncompressed !== uncompressed)) {
                throw Error('Conflicting ZIP local descriptor fields');
            }
            const descriptorSize = wide ? 20 : 12;
            const peek = Math.min(descriptorSize + 4, offset - memberEnd);
            if (peek < descriptorSize) throw Error('Missing data descriptor');
            charge(peek);
            const descriptor = localWindow.find(memberEnd, peek) ?? await localWindow.fill(memberEnd, peek, prefetch);
            const start = descriptor.readUInt32LE(0) === 0x08074b50 ? 4 : 0;
            if (peek < descriptorSize + start) throw Error('Truncated ZIP descriptor');
            const descriptorCompressed = wide ? safe64(descriptor.readBigUInt64LE(start + 4)) : descriptor.readUInt32LE(start + 4);
            const descriptorUncompressed = wide ? safe64(descriptor.readBigUInt64LE(start + 12)) : descriptor.readUInt32LE(start + 8);
            if (descriptor.readUInt32LE(start) !== crc || descriptorCompressed !== compressed || descriptorUncompressed !== uncompressed) {
                throw Error('Conflicting ZIP descriptor');
            }
            memberEnd += descriptorSize + start;
        } else if (localCrc !== crc || localCompressed !== compressed || localUncompressed !== uncompressed) {
            throw Error('Conflicting ZIP sizes/CRC');
        }
        collect?.({ name, method, compressed, uncompressed, local, data, end: memberEnd, directory });
        starts[i] = local;
        ends[i] = memberEnd;
        if (local !== precedingEnd) contiguous = false;
        precedingEnd = memberEnd;
        at += 46 + n + x + comment;
    }
    if (at !== directoryEnd) throw Error('Invalid directory length');
    if (!contiguous) {
        const order = await sortedIndices(count, (a, b) => starts[a] - starts[b], budget.check);
        precedingEnd = 0;
        for (let i = 0; i < count; i++) {
            const entry = order[i];
            if (starts[entry] !== precedingEnd) throw Error('Overlapping/unindexed ZIP data');
            precedingEnd = ends[entry];
            if (i % 4096 === 0) {
                budget.check();
                await setImmediate();
            }
        }
    }
    if (precedingEnd !== offset) throw Error('Unindexed ZIP data');
    await paths.validate(budget.check);
    budget.check();
    return { count, centralBytes: length, metadataBytes: metadata, bytesRead: budget.bytesRead,
        readOperations: budget.readOperations, pathSlabBytes: paths.allocatedBytes };
}

// 3MF, KMZ and USDZ still need details and retain their existing package limits.
export async function inspectArchive(h: FileHandle, size: number): Promise<ArchiveEntry[]> {
    const entries: ArchiveEntry[] = [];
    await scanArchive(h, size, packageLimits, undefined, entry => entries.push(entry));
    return entries;
}

export function inspectProjectZip(h: FileHandle, size: number, signal?: AbortSignal) {
    return scanArchive(h, size, projectLimits, signal);
}
