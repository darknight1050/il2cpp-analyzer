//https://github.com/bmancini55/node-buffer-cursor

import assert from "assert";
import Bn from "bn.js";
import type Struct from "structron";

export default class PositionalBuffer {
    private readonly _buffer: Buffer;
    private readonly _startPosition: number;
    private _position: number;

    constructor(buffer: Buffer, startPosition = 0) {
        assert(Buffer.isBuffer(buffer), "No buffer");
        this._buffer = buffer;
        this._startPosition = startPosition;
        this._position = startPosition;
    }

    get position(): number {
        return this._position - this._startPosition;
    }

    set position(value: number | bigint) {
        this._position = this._startPosition + Number(value);
    }

    get buffer(): Buffer {
        return this._buffer;
    }

    copy(startPosition: number | bigint = 0): PositionalBuffer {
        if (typeof startPosition === "bigint")
            startPosition = Number(startPosition);
        if (!Number.isSafeInteger(startPosition) || startPosition < 0)
            throw new TypeError(
                `Invalid PositionalBuffer offset: ${startPosition}`
            );
        return new PositionalBuffer(this._buffer, startPosition);
    }

    // `length` is how far the position moves. Pass 0 to peek without moving.

    readInt8(length = 1): number {
        const result = this._buffer.readInt8(this._position);
        this._position += length;
        return result;
    }

    readUInt8(length = 1): number {
        const result = this._buffer.readUInt8(this._position);
        this._position += length;
        return result;
    }

    readInt16(length = 2): number {
        const result = this._buffer.readInt16LE(this._position);
        this._position += length;
        return result;
    }

    readUInt16(length = 2): number {
        const result = this._buffer.readUInt16LE(this._position);
        this._position += length;
        return result;
    }

    readInt32(length = 4): number {
        const result = this._buffer.readInt32LE(this._position);
        this._position += length;
        return result;
    }

    readUInt32(length = 4): number {
        const result = this._buffer.readUInt32LE(this._position);
        this._position += length;
        return result;
    }

    readBigInt64(length = 8): bigint {
        const result = this._buffer.readBigInt64LE(this._position);
        this._position += length;
        return result;
    }

    readBigUInt64(length = 8): bigint {
        const result = this._buffer.readBigUInt64LE(this._position);
        this._position += length;
        return result;
    }

    //https://gitlab.com/mjbecze/leb128
    readLEB128(): number {
        const num = new Bn(0);
        let shift = 0;
        while (true) {
            const byt = this.readUInt8();
            num.ior(new Bn(byt & 0x7f).shln(shift));
            shift += 7;
            if (byt >> 7 === 0) {
                break;
            }
        }
        return Number(num.fromTwos(shift));
    }

    readULEB128(): number {
        const num = new Bn(0);
        let shift = 0;
        while (true) {
            const byt = this.readUInt8();
            num.ior(new Bn(byt & 0x7f).shln(shift));
            if (byt >> 7 === 0) {
                break;
            } else {
                shift += 7;
            }
        }
        return Number(num);
    }

    readStruct(struct: Struct): any {
        const result = struct.read(this._buffer, this._position);
        this._position += struct.SIZE;
        return result;
    }

    readCString(): string {
        let len = 0;
        while (this._buffer.readUInt8(this._position + len) != 0) {
            len++;
            if (len >= this._buffer.length) {
                throw new Error("Null terminated string went outside buffer!");
            }
        }
        const result = this._buffer.toString(
            "ascii",
            this._position,
            this._position + len
        );
        this._position += len + 1;
        return result;
    }

    /** A copy of the next `length` bytes. */
    readBuffer(length: number): Buffer {
        const result = Buffer.from(
            this._buffer.subarray(this._position, this._position + length)
        );
        this._position += length;
        return result;
    }
}
