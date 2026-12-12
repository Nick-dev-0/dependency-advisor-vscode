import { Readable } from 'node:stream';
import * as yauzl from 'yauzl';

// yauzl's own in-memory reader hands every read back through setImmediate. A large JAR needs
// about three reads per entry, so the scan waits for the event loop tens of thousands of times,
// and each wait grows with whatever else the extension host is doing. This reader answers
// directly and only yields to the event loop every few hundred reads.
const READS_BETWEEN_YIELDS = 64;

type ReadCallback = (error: Error | null, bytesRead?: number) => void;

export class BufferZipReader extends yauzl.RandomAccessReader {
    private readsSinceYield = 0;

    constructor(private readonly content: Buffer) {
        super();
    }

    _readStreamForRange(start: number, end: number): Readable {
        const range = this.content.subarray(start, end);

        return new Readable({
            read() {
                this.push(range);
                this.push(null);
            }
        });
    }

    read(buffer: Buffer, offset: number, length: number, position: number, callback: (error: Error | null) => void): void {
        if (!(0 <= offset && offset <= buffer.length)) {
            throw new RangeError(`offset outside buffer: 0 <= ${offset} <= ${buffer.length}`);
        }

        if (position < 0) {
            throw new RangeError(`position is negative: ${position}`);
        }

        // Reads past the end are clamped instead of failing, like yauzl's own buffer reader.
        const bytesToRead = Math.max(0, Math.min(length, buffer.length - offset, this.content.length - position));

        if (bytesToRead > 0) {
            this.content.copy(buffer, offset, position, position + bytesToRead);
        }

        const respond = callback as ReadCallback;

        if (++this.readsSinceYield >= READS_BETWEEN_YIELDS) {
            this.readsSinceYield = 0;
            setImmediate(() => respond(null, bytesToRead));
        } else {
            respond(null, bytesToRead);
        }
    }
}
