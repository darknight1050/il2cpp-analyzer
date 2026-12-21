import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DWARFEncodings as DW, readDWARFForm } from "../src/elf/dwarfencodings";
import { searchDWARFLines } from "../src/elf/dwarfparser";
import { readELF, type ELFSections } from "../src/elf/elfparser";
import PositionalBuffer from "../src/elf/positionalBuffer";

test.each([
    [2, 8, 8],
    [2, 4, 4],
    [3, 8, 4],
    [4, 8, 4],
])(
    "DWARF %i with %i-byte addresses reads %i-byte references",
    (version, address_size, width) => {
        const buffer = new PositionalBuffer(Buffer.alloc(8));
        readDWARFForm(buffer, DW.DW_FORM_ref_addr, { version, address_size });
        expect(buffer.position).toBe(width);
    }
);

test("indirect references use the same DWARF 2 address size", () => {
    const buffer = new PositionalBuffer(
        Buffer.from([DW.DW_FORM_ref_addr, 1, 0, 0, 0, 2, 0, 0, 0])
    );
    const header = { version: 2, address_size: 8 };
    expect(readDWARFForm(buffer, DW.DW_FORM_indirect, header)).toBe(0x200000001n);
});

// One compile unit covers [0x10, 0x20). Its line program extends past the
// end so a lookup at 0x20 will expose an incorrectly inclusive PC range.
function fixture(version: number, useRanges: boolean) {
    const u32 = (n: number) => [n, 0, 0, 0];
    const addr = (n: number) => [...u32(n), ...u32(0)];
    const unit = (bytes: number[]) => [...u32(bytes.length), ...bytes];
    const offsetForm = version < 4 ? DW.DW_FORM_data4 : DW.DW_FORM_sec_offset;
    const abbrev = [
        1, DW.DW_TAG_compile_unit, DW.DW_CHILDREN_no,
        DW.DW_AT_comp_dir, DW.DW_FORM_string,
        DW.DW_AT_stmt_list, offsetForm,
    ];
    const info = [version, 0, ...u32(0), 8, 1, ...Buffer.from("src\0"), ...u32(0)];
    if (useRanges) {
        abbrev.push(DW.DW_AT_ranges, offsetForm);
        info.push(...u32(0));
    } else {
        abbrev.push(DW.DW_AT_low_pc, DW.DW_FORM_addr);
        abbrev.push(DW.DW_AT_high_pc, version < 4 ? DW.DW_FORM_addr : DW.DW_FORM_data4);
        info.push(...addr(0x10), ...(version < 4 ? addr(0x20) : u32(0x10)));
    }

    const header = [
        1, ...(version >= 4 ? [1] : []), // minimum length, optional max operations
        1, -5, 14, 10, // default_is_stmt, line_base, line_range, opcode_base
        0, 1, 1, 1, 1, 0, 0, 0, 1, // standard opcode lengths
        0, ...Buffer.from("a.c\0"), 0, 0, 0, 0,
    ];
    const line = [
        version, 0, ...u32(header.length), ...header,
        0, 9, DW.DW_LNE_set_address, ...addr(0x10),
        DW.DW_LNS_copy,
        DW.DW_LNS_advance_pc, 0x20,
        0, 1, DW.DW_LNE_end_sequence,
    ];
    const bytes: number[] = [];
    const sections: ELFSections = {};
    for (const [name, data] of Object.entries({
        ".debug_abbrev": [...abbrev, 0, 0, 0],
        ".debug_info": unit(info),
        ".debug_line": unit(line),
        ".debug_ranges": [...addr(0x10), ...addr(0x20), ...addr(0), ...addr(0)],
    })) {
        sections[name] = { offset: bytes.length, size: data.length };
        bytes.push(...data);
    }
    return { buffer: Buffer.from(bytes), sections };
}

test.each([
    [2, false],
    [3, true],
    [4, false],
])("DWARF %i line lookup (range list %s)", (version, useRanges) => {
    const { buffer, sections } = fixture(version, useRanges);
    const result = searchDWARFLines(buffer, sections, ["0x10", "0x1f", "0x20"]);
    expect(result["0x10"][0]).toMatchObject({ file: "src/a.c", line: 1 });
    expect(result["0x1f"][0]).toMatchObject({ file: "src/a.c", line: 1 });
    expect(result["0x20"]).toBeUndefined();
});

// Set TRACKS_DEBUG_SO to the debug_libtracks.so asset from bsq-ports/Tracks v2.5.4.
const tracks = process.env.TRACKS_DEBUG_SO;
const tracksTest = tracks ? test : test.skip;
tracksTest("Tracks 2.5.4 resolves mixed Rust and C++ units", () => {
    const buffer = readFileSync(tracks!);
    expect(createHash("sha256").update(buffer).digest("hex")).toBe(
        "61901e2cd13fe2a0273bf0963ab5888b56ed646f168e01eaa56283dde2879079"
    );
    const { sections } = readELF(buffer);
    // First frames from llvm-symbolizer. Easings starts at a range boundary.
    const expected: Record<string, [string, number]> = {
        "0x130c4c": ["/Animation/Animation.cpp", 13],
        "0x132a68": ["/Animation/Easings.cpp", 4],
        "0x1332d0": ["/Animation/Events.cpp", 39],
        "0x13dabc": ["/Animation/PointDefinition.cpp", 17],
        "0x8ad34": ["/alloc/src/raw_vec/mod.rs", 887],
    };
    for (const [pc, [suffix, line]] of Object.entries(expected)) {
        const result = searchDWARFLines(buffer, sections, [pc]);
        expect(result[pc]?.[0]).toMatchObject({
            file: expect.stringContaining(suffix),
            line,
        });
    }
}, 30000);
