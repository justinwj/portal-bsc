import { setImmediate } from 'node:timers/promises';

const slabSize = 1024 * 1024;
const indicesPerRun = 4096;

export async function sortedIndices(count: number, compare: (a: number, b: number) => number, check: () => void) {
    let source = new Uint32Array(count);
    let ordered = true;
    for (let i = 0; i < count; i++) {
        source[i] = i;
        if (ordered && i && compare(i - 1, i) > 0) ordered = false;
        if (i && i % indicesPerRun === 0) {
            check();
            await setImmediate();
        }
    }
    if (ordered) return source;

    for (let i = 0; i < count; i += indicesPerRun) {
        check();
        source.subarray(i, i + indicesPerRun).sort(compare);
        await setImmediate();
    }
    let scratch = new Uint32Array(count);
    for (let width = indicesPerRun; width < count; width *= 2) {
        for (let begin = 0; begin < count; begin += 2 * width) {
            const middle = Math.min(begin + width, count), end = Math.min(begin + 2 * width, count);
            let left = begin, right = middle;
            for (let position = begin; position < end; position++) {
                scratch[position] = right === end || (left < middle && compare(source[left], source[right]) <= 0)
                    ? source[left++] : source[right++];
                if (position % indicesPerRun === 0) {
                    check();
                    await setImmediate();
                }
            }
        }
        [source, scratch] = [scratch, source];
    }
    return source;
}

export class ArchivePathIndex {
    private readonly slabs: Buffer[] = [];
    private readonly offsets: Uint32Array;
    private readonly lengths: Uint16Array;
    private readonly directories: Uint8Array;
    private next = slabSize;

    constructor(count: number, private readonly maxSlabBytes: number) {
        this.offsets = new Uint32Array(count);
        this.lengths = new Uint16Array(count);
        this.directories = new Uint8Array(count);
    }

    get allocatedBytes() { return this.slabs.length * slabSize; }

    add(i: number, path: string, directory: boolean) {
        // NUL is prohibited in names. Using it for slash makes a bare path
        // and all its descendants adjacent, even when names like "a-" exist.
        const key = (directory ? path.slice(0, -1) : path).normalize('NFC').toLowerCase().replace(/\//g, '\0');
        const length = Buffer.byteLength(key);
        if (length >= 65536) throw Error('Oversized normalized ZIP path');
        if (this.next + length > slabSize) {
            if (this.allocatedBytes + slabSize > this.maxSlabBytes) throw Error('ZIP path index budget exceeded');
            this.slabs.push(Buffer.allocUnsafe(slabSize));
            this.next = 0;
        }
        this.offsets[i] = (this.slabs.length - 1) * slabSize + this.next;
        this.lengths[i] = length;
        this.directories[i] = Number(directory);
        this.slabs[this.slabs.length - 1].write(key, this.next, length, 'utf8');
        this.next += length;
    }

    async validate(check: () => void) {
        const compare = (a: number, b: number, bLength = this.lengths[b]) => {
            const aOffset = this.offsets[a], bOffset = this.offsets[b];
            const aStart = aOffset % slabSize, bStart = bOffset % slabSize;
            return this.slabs[Math.floor(aOffset / slabSize)].compare(this.slabs[Math.floor(bOffset / slabSize)],
                bStart, bStart + bLength, aStart, aStart + this.lengths[a]);
        };
        const sorted = await sortedIndices(this.offsets.length, compare, check);
        for (let i = 1; i < sorted.length; i++) {
            const a = sorted[i - 1], b = sorted[i], length = this.lengths[a], offset = this.offsets[b];
            if (length === this.lengths[b] && compare(a, b) === 0) throw Error('Conflicting ZIP member name');
            if (!this.directories[a] && length < this.lengths[b]
                && this.slabs[Math.floor(offset / slabSize)][offset % slabSize + length] === 0
                && compare(a, b, length) === 0) throw Error('File/directory conflict');
            if (i % indicesPerRun === 0) {
                check();
                await setImmediate();
            }
        }
    }
}
