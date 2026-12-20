import Struct from "structron";
import {
    DWARFEncodings,
    readDWARFForm,
    type DWARFFormValue,
} from "./dwarfencodings";
import type { ELFSections } from "./elfparser";
import PositionalBuffer from "./positionalBuffer";
import { SBYTE } from "./types";

/** A source location found for an address. */
export interface SourceLocation {
    file: string;
    line: number | undefined;
    column: number | undefined;
}

/** Address (as given, e.g. "0x1234") -> locations, innermost inline first. */
export type DWARFSearchResults = Record<string, SourceLocation[]>;

type Range = [bigint, bigint];
type AttributeValue = DWARFFormValue | Range[] | undefined;

interface DebugInformationEntry {
    address: number;
    parent?: DebugInformationEntry;
    tag: number;
    children: DebugInformationEntry[];
    attributes: Record<number, AttributeValue>;
}

interface AbbreviationAttribute {
    name: number;
    form: number;
}

interface Abbreviation {
    tag: number;
    hasChildren: number;
    attributes: AbbreviationAttribute[];
}

interface DWARFDebugInfoHeaderData {
    unit_length: number;
    version: number;
    debug_abbrev_offset: number;
    address_size: number;
}

interface CompilationUnit {
    offset: number;
    buffer: PositionalBuffer;
    header: DWARFDebugInfoHeaderData;
    abbreviations: Record<number, Abbreviation>;
    topDebugInformationEntry: DebugInformationEntry;
    fullRead: boolean;
}

interface DWARFDebugLineHeaderData {
    unit_length: number;
    version: number;
    header_length: number;
    minimum_instruction_length: number;
    maximum_operations_per_instruction: number;
    default_is_stmt: number;
    line_base: number;
    line_range: number;
    opcode_base: number;
}

interface LineFile {
    name: string;
    dir: number;
    time: number;
    size: number;
}

interface LineRegisters {
    address: bigint;
    op_index: number;
    file: number;
    line: number;
    column: number;
    is_stmt: boolean | number;
    basic_block: boolean;
    end_sequence: boolean;
    prologue_end: boolean;
    epilogue_begin: boolean;
    isa: number;
    discriminator: number;
}

const DWARFDebugLineHeader = new Struct()
    .addMember(Struct.TYPES.UINT, "unit_length")
    .addMember(Struct.TYPES.USHORT, "version")
    .addMember(Struct.TYPES.UINT, "header_length")
    .addMember(Struct.TYPES.BYTE, "minimum_instruction_length")
    .addMember(Struct.TYPES.BYTE, "maximum_operations_per_instruction")
    .addMember(Struct.TYPES.BYTE, "default_is_stmt")
    .addMember(SBYTE, "line_base")
    .addMember(Struct.TYPES.BYTE, "line_range")
    .addMember(Struct.TYPES.BYTE, "opcode_base");

// Typed attribute accessors. An attribute's value type depends on its form, so
// these check the type instead of trusting the attribute name.
const attributeBigInt = (
    die: DebugInformationEntry,
    name: number
): bigint | undefined => {
    const value = die.attributes[name];
    return typeof value === "bigint" ? value : undefined;
};

const attributeNumber = (
    die: DebugInformationEntry,
    name: number
): number | undefined => {
    const value = die.attributes[name];
    if (typeof value === "number") return value;
    if (typeof value === "bigint") return Number(value);
    return undefined;
};

const attributeString = (
    die: DebugInformationEntry,
    name: number
): string | undefined => {
    const value = die.attributes[name];
    return typeof value === "string" ? value : undefined;
};

const attributeRanges = (
    die: DebugInformationEntry,
    name: number
): Range[] | undefined => {
    const value = die.attributes[name];
    return Array.isArray(value) ? value : undefined;
};

const isAddressInDIE = (
    debugInformationEntry: DebugInformationEntry,
    address: bigint
): boolean => {
    const ranges = attributeRanges(
        debugInformationEntry,
        DWARFEncodings.DW_AT_ranges
    );
    if (ranges) {
        for (const range of ranges) {
            if (address >= range[0] && address <= range[1]) return true;
        }
    }
    const low_pc = attributeBigInt(
        debugInformationEntry,
        DWARFEncodings.DW_AT_low_pc
    );
    const high_pc = attributeBigInt(
        debugInformationEntry,
        DWARFEncodings.DW_AT_high_pc
    );
    if (low_pc && high_pc) {
        if (address >= low_pc && address <= high_pc) return true;
    }
    return false;
};

const searchDIE = (
    debugInformationEntry: DebugInformationEntry,
    address: bigint
): DebugInformationEntry | undefined => {
    if (
        isAddressInDIE(debugInformationEntry, address) ||
        debugInformationEntry.tag == DWARFEncodings.DW_TAG_namespace
    ) {
        for (let child of debugInformationEntry.children) {
            const result = searchDIE(child, address);
            if (result && result.tag != DWARFEncodings.DW_TAG_namespace)
                return result;
        }
        return debugInformationEntry;
    }
    return undefined;
};

/** Parses "0x1234" style addresses. Ones that do not parse are skipped. */
const parseAddress = (address: string): bigint | undefined => {
    try {
        return BigInt(address);
    } catch {
        return undefined;
    }
};

const directoryOf = (
    cu: CompilationUnit,
    lines: ReturnType<typeof readDWARFLineCU>,
    file: LineFile
): string | undefined =>
    file.dir == 0
        ? attributeString(
              cu.topDebugInformationEntry,
              DWARFEncodings.DW_AT_comp_dir
          )
        : lines.include_directories[file.dir - 1];

/**
 * Looks up source locations for addresses in a .so with debug info. Found
 * addresses are removed from `addresses`.
 */
export const searchDWARFLines = (
    inBuffer: Buffer,
    sections: ELFSections,
    addresses: string[]
): DWARFSearchResults => {
    let searchResults: DWARFSearchResults = {};
    const buffer = new PositionalBuffer(inBuffer);
    let offset = 0;
    do {
        const cu = readDWARFInfoCUStart(buffer, sections, offset);
        //    length (4)
        offset += 4 + cu.header.unit_length;
        const stmt_list = attributeNumber(
            cu.topDebugInformationEntry,
            DWARFEncodings.DW_AT_stmt_list
        );
        for (const address of Object.assign([], addresses) as string[]) {
            const target = parseAddress(address);
            if (target === undefined) continue;
            // Without a line table there is nothing to resolve the address to.
            if (stmt_list === undefined) continue;
            if (isAddressInDIE(cu.topDebugInformationEntry, target)) {
                if (!cu.fullRead) readDWARFInfoCUFull(cu, sections);
                const lines = readDWARFLineCU(buffer, sections, stmt_list);
                const searchResult: SourceLocation[] = [];
                for (let i = 1; i < lines.matrix.length; i++) {
                    const register = lines.matrix[i];
                    if (register.address > target) {
                        const lastRegister = lines.matrix[i - 1];
                        const file = lines.file_names[lastRegister.file - 1];
                        searchResult.push({
                            file: directoryOf(cu, lines, file) + "/" + file.name,
                            line: lastRegister.line,
                            column: lastRegister.column,
                        });
                        break;
                    }
                }
                const result = searchDIE(cu.topDebugInformationEntry, target);
                if (result) {
                    let currentDebugInformationEntry: DebugInformationEntry | undefined =
                        result;
                    while (currentDebugInformationEntry) {
                        const callFile = attributeNumber(
                            currentDebugInformationEntry,
                            DWARFEncodings.DW_AT_call_file
                        );
                        if (callFile) {
                            const file = lines.file_names[callFile - 1];
                            searchResult.push({
                                file:
                                    directoryOf(cu, lines, file) +
                                    "/" +
                                    file.name,
                                line: attributeNumber(
                                    currentDebugInformationEntry,
                                    DWARFEncodings.DW_AT_call_line
                                ),
                                column: attributeNumber(
                                    currentDebugInformationEntry,
                                    DWARFEncodings.DW_AT_call_column
                                ),
                            });
                        }
                        currentDebugInformationEntry =
                            currentDebugInformationEntry.parent;
                    }
                }
                if (searchResult.length > 0) {
                    searchResults[address] = searchResult;
                    addresses.splice(addresses.indexOf(address), 1);
                    if (addresses.length <= 0) return searchResults;
                }
            }
        }
    } while (offset < sections[".debug_info"].size);
    return searchResults;
};

const readDWARFLineCU = (
    inBuffer: PositionalBuffer,
    sections: ELFSections,
    offset: number
) => {
    const buffer = inBuffer.copy(sections[".debug_line"].offset + offset);
    const header: DWARFDebugLineHeaderData = buffer.readStruct(
        DWARFDebugLineHeader
    );
    const standard_opcode_count = header.opcode_base - 1;
    const standard_opcode_lengths = [standard_opcode_count];
    for (let i = 0; i < standard_opcode_count; i++)
        standard_opcode_lengths[i] = buffer.readUInt8();

    const include_directories: string[] = [];
    while (buffer.readUInt8(0) != 0) {
        include_directories.push(buffer.readCString());
    }
    buffer.position += 1;

    const file_names: LineFile[] = [];
    while (buffer.readUInt8(0) != 0) {
        file_names.push({
            name: buffer.readCString(),
            dir: buffer.readULEB128(),
            time: buffer.readULEB128(),
            size: buffer.readULEB128(),
        });
    }

    //length (4) + version (2) + header_length (4)
    buffer.position = 4 + 2 + 4 + header.header_length;

    const startRegisters: LineRegisters = {
        address: BigInt(0),
        op_index: 0,
        file: 1,
        line: 1,
        column: 0,
        is_stmt: header.default_is_stmt,
        basic_block: false,
        end_sequence: false,
        prologue_end: false,
        epilogue_begin: false,
        isa: 0,
        discriminator: 0,
    };
    const matrix: LineRegisters[] = [];
    let registers: LineRegisters = Object.assign({}, startRegisters);
    //                  length (4)
    while (buffer.position < 4 + header.unit_length) {
        //const opcodeAddress = sectionOffset + buffer.position;
        const opcode = buffer.readUInt8();
        if (opcode == 0) {
            const instruction_length = buffer.readULEB128();
            const instruction_end = buffer.position + instruction_length;
            const extended_opcode = buffer.readUInt8();
            switch (extended_opcode) {
                case DWARFEncodings.DW_LNE_end_sequence: {
                    registers.end_sequence = true;
                    matrix.push(Object.assign({}, registers));
                    registers = Object.assign({}, startRegisters);
                    //console.log("[" + (opcodeAddress).toString(16) + "] Extended opcode "  + extended_opcode + ": End of Sequence");
                    //console.log("");
                    break;
                }
                case DWARFEncodings.DW_LNE_set_address: {
                    registers.address = buffer.readBigUInt64();
                    registers.op_index = 0;
                    //console.log("[" + (opcodeAddress).toString(16) + "] Extended opcode "  + extended_opcode + ": set Address to "  + registers.address.toString(16));
                    break;
                }
                case DWARFEncodings.DW_LNE_define_file: {
                    //Unimplemented
                    console.log("Warning: DW_LNE_define_file unimplemented");
                    break;
                }
                case DWARFEncodings.DW_LNE_set_discriminator: {
                    registers.discriminator = buffer.readULEB128();
                    break;
                }
            }
            buffer.position = instruction_end;
        } else if (opcode < header.opcode_base) {
            switch (opcode) {
                case DWARFEncodings.DW_LNS_copy: {
                    matrix.push(Object.assign({}, registers));
                    registers.discriminator = 0;
                    registers.basic_block = false;
                    registers.prologue_end = false;
                    registers.epilogue_begin = false;
                    //console.log("[" + (opcodeAddress).toString(16) + "] Copy");
                    break;
                }
                case DWARFEncodings.DW_LNS_advance_pc: {
                    const operation_advance = buffer.readULEB128();
                    const advanceAddress = BigInt(
                        Math.floor(
                            header.minimum_instruction_length *
                                ((registers.op_index + operation_advance) /
                                    header.maximum_operations_per_instruction)
                        )
                    );
                    registers.address += advanceAddress;
                    if (header.maximum_operations_per_instruction != 1)
                        registers.op_index =
                            (registers.op_index + operation_advance) %
                            header.maximum_operations_per_instruction;
                    //console.log("[" + (opcodeAddress).toString(16) + "] Advance PC by " + advanceAddress + " to " + registers.address.toString(16));
                    break;
                }
                case DWARFEncodings.DW_LNS_advance_line: {
                    registers.line += buffer.readLEB128();
                    //console.log("[" + (opcodeAddress).toString(16) + "] Advance Line by " + operand.value + " to " + registers.line);
                    break;
                }
                case DWARFEncodings.DW_LNS_set_file: {
                    registers.file = buffer.readULEB128();
                    //console.log("[" + (opcodeAddress).toString(16) + "] Set File Name to entry " +  registers.file + " in the File Name Table");
                    break;
                }
                case DWARFEncodings.DW_LNS_set_column: {
                    registers.column = buffer.readULEB128();
                    //console.log("[" + (opcodeAddress).toString(16) + "] Set column to " + registers.column);
                    break;
                }
                case DWARFEncodings.DW_LNS_negate_stmt: {
                    registers.is_stmt = !registers.is_stmt;
                    //console.log("[" + (opcodeAddress).toString(16) + "] Set is_stmt to " + Number(registers.is_stmt));
                    break;
                }
                case DWARFEncodings.DW_LNS_set_basic_block: {
                    registers.basic_block = true;
                    break;
                }
                case DWARFEncodings.DW_LNS_const_add_pc: {
                    const adjusted_opcode = 255 - header.opcode_base;
                    const operation_advance =
                        adjusted_opcode / header.line_range;
                    const advanceAddress = BigInt(
                        Math.floor(
                            header.minimum_instruction_length *
                                ((registers.op_index + operation_advance) /
                                    header.maximum_operations_per_instruction)
                        )
                    );
                    registers.address += advanceAddress;
                    if (header.maximum_operations_per_instruction != 1)
                        registers.op_index =
                            (registers.op_index + operation_advance) %
                            header.maximum_operations_per_instruction;
                    //console.log("[" + (opcodeAddress).toString(16) + "] Advance PC by constant " + advanceAddress + " to " + registers.address.toString(16));
                    break;
                }
                case DWARFEncodings.DW_LNS_fixed_advance_pc: {
                    registers.address += BigInt(buffer.readUInt16());
                    registers.op_index = 0;
                    //console.log("[" + (opcodeAddress).toString(16) + "] Advance PC by fixed " + operand + " to " + registers.address.toString(16));
                    break;
                }
                case DWARFEncodings.DW_LNS_set_prologue_end: {
                    registers.prologue_end = true;
                    //console.log("[" + (opcodeAddress).toString(16) + "] Set prologue_end to true");
                    break;
                }
                case DWARFEncodings.DW_LNS_set_epilogue_begin: {
                    registers.epilogue_begin = true;
                    //console.log("[" + (opcodeAddress).toString(16) + "] Set epilogue_begin to true");
                    break;
                }
                case DWARFEncodings.DW_LNS_set_isa: {
                    registers.isa = buffer.readULEB128();
                    break;
                }
                default: {
                    for (
                        let i = 0;
                        i < standard_opcode_lengths[opcode - 1];
                        i++
                    )
                        buffer.readULEB128();
                    break;
                }
            }
        } else {
            const adjusted_opcode = opcode - header.opcode_base;
            const operation_advance = adjusted_opcode / header.line_range;
            const advanceAddress = BigInt(
                Math.floor(
                    header.minimum_instruction_length *
                        ((registers.op_index + operation_advance) /
                            header.maximum_operations_per_instruction)
                )
            );
            registers.address += advanceAddress;
            if (header.maximum_operations_per_instruction != 1)
                registers.op_index =
                    (registers.op_index + operation_advance) %
                    header.maximum_operations_per_instruction;
            const advanceLine =
                header.line_base + (adjusted_opcode % header.line_range);
            registers.line += advanceLine;

            matrix.push(Object.assign({}, registers));

            registers.basic_block = false;
            registers.prologue_end = false;
            registers.epilogue_begin = false;
            registers.discriminator = 0;
            //console.log("[" + (opcodeAddress).toString(16) + "] Special opcode " + adjusted_opcode + ": advance Address by " + advanceAddress + " to " + registers.address.toString(16) + " and Line by "+ advanceLine  + " to " + registers.line);
        }
    }
    return {
        header: header,
        include_directories: include_directories,
        file_names: file_names,
        matrix: matrix,
    };
};

const DWARFDebugInfoHeader = new Struct()
    .addMember(Struct.TYPES.UINT, "unit_length")
    .addMember(Struct.TYPES.USHORT, "version")
    .addMember(Struct.TYPES.UINT, "debug_abbrev_offset")
    .addMember(Struct.TYPES.BYTE, "address_size");

const readDWARFInfoCUStart = (
    inBuffer: PositionalBuffer,
    sections: ELFSections,
    offset: number
): CompilationUnit => {
    const buffer = inBuffer.copy(sections[".debug_info"].offset + offset);
    const header: DWARFDebugInfoHeaderData = buffer.readStruct(
        DWARFDebugInfoHeader
    );
    const abbreviations = readDWARFAbbreviationTable(
        inBuffer,
        sections,
        header.debug_abbrev_offset
    );
    const address = buffer.position;
    const abbreviationCode = buffer.readULEB128();
    const abbreviation = abbreviations[abbreviationCode];
    const debugInformationEntry: DebugInformationEntry = {
        address: offset + address,
        tag: abbreviation.tag,
        children: [],
        attributes: {},
    };
    for (const attribute of abbreviation.attributes) {
        debugInformationEntry.attributes[attribute.name] = readDWARFAttribute(
            buffer,
            sections,
            debugInformationEntry,
            attribute
        );
    }
    return {
        // Used for the address of the entries readDWARFInfoCUFull reads.
        offset: offset,
        buffer: buffer,
        header: header,
        abbreviations: abbreviations,
        topDebugInformationEntry: debugInformationEntry,
        fullRead: false,
    };
};

const readDWARFInfoCUFull = (
    compilationUnit: CompilationUnit,
    sections: ELFSections
): void => {
    const offset = compilationUnit.offset;
    const buffer = compilationUnit.buffer;
    const header = compilationUnit.header;
    const abbreviations = compilationUnit.abbreviations;
    let parentDebugInformationEntry: DebugInformationEntry | undefined =
        compilationUnit.topDebugInformationEntry;
    while (buffer.position < header.unit_length) {
        const address = buffer.position;
        const abbreviationCode = buffer.readULEB128();
        if (abbreviationCode == 0) {
            parentDebugInformationEntry = parentDebugInformationEntry?.parent;
        } else {
            const abbreviation = abbreviations[abbreviationCode];
            const debugInformationEntry: DebugInformationEntry = {
                address: offset + address,
                parent: parentDebugInformationEntry,
                tag: abbreviation.tag,
                children: [],
                attributes: {},
            };
            if (abbreviation.hasChildren)
                parentDebugInformationEntry = debugInformationEntry;
            if (debugInformationEntry.parent)
                debugInformationEntry.parent.children.push(
                    debugInformationEntry
                );
            for (const attribute of abbreviation.attributes) {
                debugInformationEntry.attributes[attribute.name] =
                    readDWARFAttribute(
                        buffer,
                        sections,
                        debugInformationEntry,
                        attribute
                    );
            }
        }
    }
    compilationUnit.fullRead = true;
};

const readDWARFAbbreviationTable = (
    inBuffer: PositionalBuffer,
    sections: ELFSections,
    offset: number
): Record<number, Abbreviation> => {
    const abbreviations: Record<number, Abbreviation> = {};
    const buffer = inBuffer.copy(sections[".debug_abbrev"].offset + offset);
    let abbreviationCode;
    while ((abbreviationCode = buffer.readULEB128()) != 0) {
        const tag = buffer.readULEB128();
        const hasChildren = buffer.readUInt8();
        const attributes: AbbreviationAttribute[] = [];
        let attributeName;
        let attributeForm;
        do {
            attributeName = buffer.readULEB128();
            attributeForm = buffer.readULEB128();
            if (!(attributeName == 0 && attributeForm == 0)) {
                attributes.push({ name: attributeName, form: attributeForm });
            } else {
                break;
            }
        } while (true);
        abbreviations[abbreviationCode] = {
            tag: tag,
            hasChildren: hasChildren,
            attributes,
        };
    }
    return abbreviations;
};

const readDWARFRanges = (
    inBuffer: PositionalBuffer,
    sections: ELFSections,
    offset: number
): Range[] => {
    const ranges: Range[] = [];
    const buffer = inBuffer.copy(sections[".debug_ranges"].offset + offset);
    let start;
    let end;
    do {
        start = buffer.readBigUInt64();
        end = buffer.readBigUInt64();
        if (start != end) {
            ranges.push([start, end]);
        } else if (start == 0n && end == 0n) {
            break;
        }
    } while (true);
    return ranges;
};

const readDWARFString = (
    buffer: PositionalBuffer,
    sections: ELFSections,
    form: number,
    value: DWARFFormValue | undefined
): string | undefined => {
    switch (form) {
        case DWARFEncodings.DW_FORM_string: {
            return value as string;
        }
        case DWARFEncodings.DW_FORM_strp: {
            return buffer
                .copy(sections[".debug_str"].offset + Number(value))
                .readCString();
        }
    }
    return undefined;
};

/**
 * The value of a constant form as a number. The data forms are read as raw
 * bytes (see readDWARFForm) and decoded here; other forms are returned as is.
 */
const readUConstant = (
    form: number,
    value: DWARFFormValue | undefined
): DWARFFormValue | undefined => {
    if (!Buffer.isBuffer(value)) return value;
    switch (form) {
        case DWARFEncodings.DW_FORM_data1: {
            return value.readUInt8();
        }
        case DWARFEncodings.DW_FORM_data2: {
            return value.readUInt16LE();
        }
        case DWARFEncodings.DW_FORM_data4: {
            return value.readUInt32LE();
        }
        case DWARFEncodings.DW_FORM_data8: {
            return value.readBigUInt64LE();
        }
    }
    return value;
};

const readDWARFAttribute = (
    buffer: PositionalBuffer,
    sections: ELFSections,
    debugInformationEntry: DebugInformationEntry,
    attribute: AbbreviationAttribute
): AttributeValue => {
    const form = attribute.form;
    const value = readDWARFForm(buffer, form);
    switch (attribute.name) {
        case DWARFEncodings.DW_AT_name:
        case DWARFEncodings.DW_AT_comp_dir: {
            return readDWARFString(buffer, sections, form, value);
        }
        case DWARFEncodings.DW_AT_high_pc: {
            // An address form is the end address itself. Any other (constant)
            // form is an offset from low_pc.
            if (form == DWARFEncodings.DW_FORM_addr) return value;
            const low_pc = attributeBigInt(
                debugInformationEntry,
                DWARFEncodings.DW_AT_low_pc
            );
            if (low_pc === undefined) return undefined;
            return low_pc + BigInt(readUConstant(form, value) as number | bigint);
        }
        case DWARFEncodings.DW_AT_ranges: {
            // DWARF 2/3 encode this as DW_FORM_data4/data8 (a Buffer here),
            // DWARF 4 as DW_FORM_sec_offset (already a number).
            return readDWARFRanges(
                buffer,
                sections,
                Number(readUConstant(form, value))
            );
        }
        case DWARFEncodings.DW_AT_decl_column:
        case DWARFEncodings.DW_AT_call_column:
        case DWARFEncodings.DW_AT_decl_file:
        case DWARFEncodings.DW_AT_call_file:
        case DWARFEncodings.DW_AT_decl_line:
        case DWARFEncodings.DW_AT_call_line: {
            return readUConstant(form, value);
        }
    }
    return value;
};
