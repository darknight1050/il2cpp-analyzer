import { searchDWARFLines } from "../src/elf/dwarfparser";
import { DWARFEncodings as D } from "../src/elf/dwarfencodings";
import type { ELFSections } from "../src/elf/elfparser";

// These tests build the smallest debug sections that show one property of the
// format, so they need no real library.

const u8 = (value: number) => Buffer.from([value & 0xff]);
const u16 = (value: number) => {
    const buffer = Buffer.alloc(2);
    buffer.writeUInt16LE(value);
    return buffer;
};
const u32 = (value: number) => {
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32LE(value);
    return buffer;
};
const u64 = (value: number | string) => {
    const buffer = Buffer.alloc(8);
    buffer.writeBigUInt64LE(BigInt(value));
    return buffer;
};
const cstring = (text: string) => Buffer.from(text + "\0");

const DW_TAG_compile_unit = 0x11;
const DW_TAG_inlined_subroutine = 0x1d;

/** Name, form and bytes. */
type Attribute = [number, number, Buffer];

interface Entry {
    tag: number;
    attributes: Attribute[];
}

const addr = (name: number, value: number): Attribute => [name, D.DW_FORM_addr, u64(value)];
const lowPc = (value: number) => addr(D.DW_AT_low_pc, value);
const highPc = (size: number): Attribute => [D.DW_AT_high_pc, D.DW_FORM_data4, u32(size)];
const ranges = (offset: number): Attribute => [D.DW_AT_ranges, D.DW_FORM_sec_offset, u32(offset)];
const lineTable: Attribute = [D.DW_AT_stmt_list, D.DW_FORM_sec_offset, u32(0)];

const inlined = (...attributes: Attribute[]): Entry => ({
    tag: DW_TAG_inlined_subroutine,
    attributes: [
        ...attributes,
        [D.DW_AT_call_file, D.DW_FORM_data1, u8(1)],
        [D.DW_AT_call_line, D.DW_FORM_data1, u8(99)],
        [D.DW_AT_call_column, D.DW_FORM_data1, u8(7)],
    ],
});

/** One compile unit with the given attributes and (childless) children. */
const buildUnit = (
    version: number,
    attributes: Attribute[],
    children: Entry[]
) => {
    const entries: Entry[] = [
        { tag: DW_TAG_compile_unit, attributes },
        ...children,
    ];
    const abbreviations = entries.map((entry, i) =>
        Buffer.concat([
            Buffer.from([i + 1, entry.tag, i === 0 ? 1 : 0]),
            ...entry.attributes.map(([name, form]) =>
                Buffer.from([name, form])
            ),
            Buffer.from([0, 0]),
        ])
    );
    const body = Buffer.concat([
        u16(version),
        u32(0), // debug_abbrev_offset
        u8(8), // address_size
        ...entries.flatMap((entry, i) => [
            u8(i + 1),
            ...entry.attributes.map(([, , bytes]) => bytes),
        ]),
        u8(0), // end of the children
    ]);
    return {
        info: Buffer.concat([u32(body.length), body]),
        abbrev: Buffer.concat([...abbreviations, u8(0)]),
    };
};

const LINE_BASE = -5;
const LINE_RANGE = 14;
const OPCODE_BASE = 13;

// Line number program instructions.
const setAddress = (address: number) =>
    Buffer.concat([Buffer.from([0, 9, D.DW_LNE_set_address]), u64(address)]);
const advancePc = (operations: number) =>
    Buffer.from([D.DW_LNS_advance_pc, operations]);
const advanceLine = (lines: number) => Buffer.from([D.DW_LNS_advance_line, lines]);
const copyRow = Buffer.from([D.DW_LNS_copy]);
const endSequence = Buffer.from([0, 1, D.DW_LNE_end_sequence]);
/** Advances the address and the line with one opcode, and adds a row. */
const special = (operations: number, lines: number) =>
    u8(lines - LINE_BASE + LINE_RANGE * operations + OPCODE_BASE);

const buildLine = (
    version: number,
    program: Buffer[],
    minimumInstructionLength = 1
) => {
    const rest = Buffer.concat([
        u8(minimumInstructionLength),
        ...(version >= 4 ? [u8(1)] : []), // maximum_operations_per_instruction
        u8(1), // default_is_stmt
        u8(LINE_BASE),
        u8(LINE_RANGE),
        u8(OPCODE_BASE),
        Buffer.from([0, 1, 1, 1, 1, 0, 0, 0, 1, 0, 0, 1]),
        cstring("dir"),
        u8(0),
        cstring("a.cpp"),
        Buffer.from([1, 0, 0]), // directory, time, size
        u8(0),
    ]);
    const body = Buffer.concat([
        u16(version),
        u32(rest.length),
        rest,
        ...program,
    ]);
    return Buffer.concat([u32(body.length), body]);
};

// Line 1 for the whole of [0x1000, 0x1100).
const simpleProgram = [
    setAddress(0x1000),
    copyRow,
    advancePc(100),
    advancePc(100),
    advancePc(56),
    endSequence,
];

interface Fixture {
    version?: number;
    attributes?: Attribute[];
    children?: Entry[];
    line?: Buffer;
    rangeList?: (number | string)[][];
}

const search = (
    addresses: string[],
    {
        version = 4,
        attributes = [lineTable, lowPc(0x1000), highPc(0x100)],
        children = [],
        line = buildLine(version, simpleProgram),
        rangeList = [],
    }: Fixture
) => {
    const { info, abbrev } = buildUnit(version, attributes, children);
    const contents = {
        ".debug_info": info,
        ".debug_abbrev": abbrev,
        ".debug_line": line,
        ".debug_ranges": Buffer.concat(rangeList.flat().map(u64)),
    };
    // The sections must not start at 0, or a missing section offset would hide.
    let file = Buffer.alloc(16);
    const sections: ELFSections = {};
    for (const [name, bytes] of Object.entries(contents)) {
        sections[name] = { offset: file.length, size: bytes.length };
        file = Buffer.concat([file, bytes]);
    }
    return searchDWARFLines(file, sections, addresses);
};

const at = (line: number, column = 0) => ({ file: "dir/a.cpp", line, column });
const callSite = at(99, 7);

test("Address advances are whole instructions", () => {
    // Both advances leave a remainder in opcode / line_range. It must be
    // dropped before the multiplication by the instruction length.
    const result = search(["0x1000", "0x1004", "0x1048", "0x104c"], {
        line: buildLine(
            4,
            [
                setAddress(0x1000),
                copyRow,
                special(1, 8),
                Buffer.from([D.DW_LNS_const_add_pc]), // 17 instructions
                advanceLine(1),
                copyRow,
                advancePc(1),
                endSequence,
            ],
            4
        ),
    });
    expect(result).toEqual({
        "0x1000": [at(1)],
        "0x1004": [at(9)],
        "0x1048": [at(10)],
        // In the unit, but after the end of the line sequence.
    });
});

test("Ranges are relative to the base address of the unit", () => {
    const result = search(["0x100c", "0x1014", "0x1024", "0x1034"], {
        children: [inlined(ranges(0))],
        rangeList: [
            [0x10, 0x18],
            // Sets a new base address for the entries after it.
            ["0xffffffffffffffff", 0x1020],
            [0x10, 0x18],
            [0, 0],
        ],
    });
    expect(result).toEqual({
        "0x100c": [at(1)],
        "0x1014": [at(1), callSite],
        "0x1024": [at(1)],
        "0x1034": [at(1), callSite],
    });
});

test("Line sequences can be in any order", () => {
    const result = search(["0x1004", "0x1030", "0x1084"], {
        line: buildLine(4, [
            setAddress(0x1080),
            advanceLine(20),
            copyRow,
            advancePc(16),
            endSequence,
            setAddress(0x1000),
            advanceLine(4),
            copyRow,
            advancePc(16),
            endSequence,
        ]),
    });
    expect(result).toEqual({
        "0x1004": [at(5)],
        // 0x1030 is in the unit, but between the sequences.
        "0x1084": [at(21)],
    });
});

test("A unit without a line table is skipped", () => {
    expect(
        search(["0x1004"], { attributes: [lowPc(0x1000), highPc(0x100)] })
    ).toEqual({});
});
