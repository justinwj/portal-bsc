import { FileHandle } from 'node:fs/promises';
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
async function read(h: FileHandle, length: number, position: number) { const b = Buffer.alloc(length); let n = 0; while (n < length) {
    const r = await h.read(b, n, length - n, position + n);
    if (!r.bytesRead)
        throw Error('Truncated ZIP metadata');
    n += r.bytesRead;
} return b; }
function safeName(name: string) {
    name = name.replace(/\\/g, '/');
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
            safeName(alternative);
            if (alternative !== name)
                throw Error('Conflicting ZIP path override');
        }
        p += n;
    }
    if (required && !zip64) throw Error('Missing ZIP64 extra');
    let cursor = 0;
    return values.map(value => value === sentinel ? zip64![cursor++] : value);
}
// Metadata inspection only: never inflate, extract, create or execute members.
export async function inspectArchive(h: FileHandle, size: number): Promise<ArchiveEntry[]> {
    if (size < 22 || !Number.isSafeInteger(size))
        throw Error('Invalid ZIP size');
    const tailSize = Math.min(size, 65557), tail = await read(h, tailSize, size - tailSize);
    let end = -1;
    for (let p = tail.length - 22; p >= 0; p--)
        if (tail.readUInt32LE(p) === 0x06054b50 && p + 22 + tail.readUInt16LE(p + 20) === tail.length) {
            end = p;
            break;
        }
    if (end < 0)
        throw Error('Missing ZIP directory');
    const classicEnd = size - tailSize + end;
    const diskCount = tail.readUInt16LE(end + 8);
    let count = tail.readUInt16LE(end + 10), length = tail.readUInt32LE(end + 12);
    let offset = tail.readUInt32LE(end + 16), directoryEnd = classicEnd;
    if (tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6) || diskCount !== count)
        throw Error('Split ZIP archives are unsupported');
    if (classicEnd >= 20) {
        const locator = await read(h, 20, classicEnd - 20);
        if (locator.readUInt32LE(0) === 0x07064b50) {
            const position = safe64(locator.readBigUInt64LE(8));
            if (locator.readUInt32LE(4) || locator.readUInt32LE(16) !== 1 || position !== classicEnd - 76)
                throw Error('Invalid or unsupported ZIP64 locator');
            const record = await read(h, 56, position);
            if (record.readUInt32LE(0) !== 0x06064b50 || record.readBigUInt64LE(4) !== 44n
                || record.readUInt32LE(16) || record.readUInt32LE(20) || record.readBigUInt64LE(24) !== record.readBigUInt64LE(32))
                throw Error('Invalid or unsupported ZIP64 directory record');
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
    if (count > 10000 || length > 8 * 1024 * 1024 || offset !== directoryEnd - length)
        throw Error('Unsupported ZIP directory');
    const central = await read(h, length, offset), entries: ArchiveEntry[] = [], keys = new Map<string, boolean>();
    let at = 0, budget = length, expanded = 0n;
    async function bounded(n: number, p: number) { budget += n; if (budget > 16 * 1024 * 1024)
        throw Error('ZIP metadata inspection budget exceeded'); return read(h, n, p); }
    for (let i = 0; i < count; i++) {
        if (at + 46 > central.length || central.readUInt32LE(at) !== 0x02014b50)
            throw Error('Invalid central entry');
        const flags = central.readUInt16LE(at + 8), method = central.readUInt16LE(at + 10), crc = central.readUInt32LE(at + 16), compressed32 = central.readUInt32LE(at + 20), uncompressed32 = central.readUInt32LE(at + 24), n = central.readUInt16LE(at + 28), x = central.readUInt16LE(at + 30), comment = central.readUInt16LE(at + 32), local32 = central.readUInt32LE(at + 42);
        if (flags & ~0x080e || ![0, 8].includes(method) || !n || n > 1024 || central.readUInt16LE(at + 34) || at + 46 + n + x + comment > central.length)
            throw Error('Unsupported ZIP entry');
        const raw = central.subarray(at + 46, at + 46 + n), originalName = flags & 0x800 ? new TextDecoder('utf-8', { fatal: true }).decode(raw) : raw.toString('latin1'), name = originalName.replace(/\\/g, '/');
        safeName(name);
        const [uncompressed, compressed, local] = extra(
            central.subarray(at + 46 + n, at + 46 + n + x), originalName, [uncompressed32, compressed32, local32]);
        expanded += BigInt(uncompressed);
        if (expanded > 1000000000000n || uncompressed > Math.max(1, compressed) * 1000)
            throw Error('ZIP expands beyond the allowed size or ratio');
        const mode = (central.readUInt32LE(at + 38) >>> 16) & 0xf000, directory = name.endsWith('/'), key = name.replace(/\/$/, '').normalize('NFC').toLowerCase();
        if (keys.has(key) || ((central.readUInt16LE(at + 4) >>> 8) === 3 && ![0, 0x8000, 0x4000].includes(mode)) || (mode === 0x4000 && !directory) || (directory && uncompressed))
            throw Error('Conflicting or special ZIP member');
        keys.set(key, directory);
        if (local + 30 > offset)
            throw Error('Invalid local entry offset');
        const header = await bounded(30, local);
        if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(6) !== flags || header.readUInt16LE(8) !== method || header.readUInt16LE(26) !== n)
            throw Error('Conflicting ZIP local header');
        const localExtra = header.readUInt16LE(28), data = local + 30 + n + localExtra;
        if (data + compressed > offset)
            throw Error('Truncated ZIP member');
        const fields = await bounded(n + localExtra, local + 30);
        if (!fields.subarray(0, n).equals(raw))
            throw Error('Conflicting ZIP names');
        const localSizes = [header.readUInt32LE(22), header.readUInt32LE(18)];
        const [localUncompressed, localCompressed] = extra(fields.subarray(n), originalName, localSizes);
        const wide = [...localSizes, uncompressed32, compressed32].includes(sentinel);
        if (method === 0 && compressed !== uncompressed)
            throw Error('Invalid stored member size');
        let memberEnd = data + compressed;
        if (flags & 8) {
            const descriptorSize = wide ? 20 : 12;
            if (memberEnd + descriptorSize > offset) throw Error('Missing data descriptor');
            const first = await bounded(4, memberEnd), start = first.readUInt32LE(0) === 0x08074b50 ? 4 : 0;
            if (memberEnd + descriptorSize + start > offset) throw Error('Truncated ZIP descriptor');
            const d = await bounded(descriptorSize + start, memberEnd);
            const descriptorCompressed = wide ? safe64(d.readBigUInt64LE(start + 4)) : d.readUInt32LE(start + 4);
            const descriptorUncompressed = wide ? safe64(d.readBigUInt64LE(start + 12)) : d.readUInt32LE(start + 8);
            if (d.readUInt32LE(start) !== crc || descriptorCompressed !== compressed || descriptorUncompressed !== uncompressed)
                throw Error('Conflicting ZIP descriptor');
            memberEnd += d.length;
        }
        else if (header.readUInt32LE(14) !== crc || localCompressed !== compressed || localUncompressed !== uncompressed)
            throw Error('Conflicting ZIP sizes/CRC');
        entries.push({ name, method, compressed, uncompressed, local, data, end: memberEnd, directory });
        at += 46 + n + x + comment;
    }
    if (at !== central.length)
        throw Error('Invalid directory length');
    let previous = 0;
    for (const e of [...entries].sort((a, b) => a.local - b.local)) {
        if (e.local !== previous)
            throw Error('Overlapping/unindexed ZIP data');
        previous = e.end;
        const parts = e.name.replace(/\/$/, '').normalize('NFC').toLowerCase().split('/');
        parts.pop();
        while (parts.length) {
            if (keys.get(parts.join('/')) === false)
                throw Error('File/directory conflict');
            parts.pop();
        }
    }
    if (previous !== offset)
        throw Error('Unindexed ZIP data');
    return entries;
}
