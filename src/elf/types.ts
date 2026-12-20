// Extra structron member types. structron has no 64-bit or signed byte type.
// These used to be added to Struct.TYPES at runtime; as exports, the
// compiler can check where they are used.

/** structron does not export its WriteContext type; this is the part used. */
interface WriteContext {
    buffer: Buffer;
}

/** Shape structron expects for a member type. */
export interface StructType<T> {
    read(buffer: Buffer, offset: number): T;
    write(value: T, context: WriteContext, offset: number): void;
    SIZE: number;
}

/** Unsigned 64-bit little endian, read as a Number (exact up to 2^53). */
export const ULONG: StructType<number> = {
    read(buffer, offset) {
        return Number(buffer.readBigUInt64LE(offset));
    },
    write(value, context, offset) {
        context.buffer.writeBigUInt64LE(BigInt(value), offset);
    },
    SIZE: 8,
};

export const SBYTE: StructType<number> = {
    read(buffer, offset) {
        return buffer.readInt8(offset);
    },
    write(value, context, offset) {
        context.buffer.writeInt8(value, offset);
    },
    SIZE: 1,
};
