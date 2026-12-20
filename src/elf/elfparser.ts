import Struct from "structron";
import { ULONG } from "./types";

//https://github.com/facebookincubator/oculus-linux-kernel/blob/oculus-quest-kernel-master/include/uapi/linux/elf.h

const SHT_PROGBITS = 1;
const SHT_NOTE = 7;

const Elf64_Ehdr = new Struct()
    .addMember(Struct.TYPES.SKIP(16), "e_ident")
    .addMember(Struct.TYPES.USHORT, "e_type")
    .addMember(Struct.TYPES.USHORT, "e_machine")
    .addMember(Struct.TYPES.UINT, "e_version")
    .addMember(ULONG, "e_entry")
    .addMember(ULONG, "e_phoff")
    .addMember(ULONG, "e_shoff")
    .addMember(Struct.TYPES.UINT, "e_flags")
    .addMember(Struct.TYPES.USHORT, "e_ehsize")
    .addMember(Struct.TYPES.USHORT, "e_phentsize")
    .addMember(Struct.TYPES.USHORT, "e_phnum")
    .addMember(Struct.TYPES.USHORT, "e_shentsize")
    .addMember(Struct.TYPES.USHORT, "e_shnum")
    .addMember(Struct.TYPES.USHORT, "e_shstrndx");

const Elf64_Shdr = new Struct()
    .addMember(Struct.TYPES.UINT, "sh_name")
    .addMember(Struct.TYPES.UINT, "sh_type")
    .addMember(ULONG, "sh_flags")
    .addMember(ULONG, "sh_addr")
    .addMember(ULONG, "sh_offset")
    .addMember(ULONG, "sh_size")
    .addMember(Struct.TYPES.UINT, "sh_link")
    .addMember(Struct.TYPES.UINT, "sh_info")
    .addMember(ULONG, "sh_addralign")
    .addMember(ULONG, "sh_entsize");

const Elf64_Nhdr = new Struct()
    .addMember(Struct.TYPES.UINT, "n_namesz")
    .addMember(Struct.TYPES.UINT, "n_descsz")
    .addMember(Struct.TYPES.UINT, "n_type");

/** Where a section is in the file. */
export interface ELFSection {
    offset: number;
    size: number;
}

export type ELFSections = Record<string, ELFSection>;

interface Elf64Header {
    e_shoff: number;
    e_shentsize: number;
    e_shnum: number;
    e_shstrndx: number;
}

interface Elf64SectionHeader {
    sh_name: number;
    sh_type: number;
    sh_offset: number;
    sh_size: number;
}

interface Elf64Note {
    n_namesz: number;
    n_descsz: number;
    n_type: number;
}

export interface ELF {
    buildID: string | undefined;
    sections: ELFSections;
}

const readNullTerminatedString = (buffer: Buffer, offset: number): string => {
    let len = 0;
    while (buffer.readUInt8(offset + len) != 0) {
        len++;
        if (len >= buffer.length) {
            throw new Error("Null terminated string went outside buffer!");
        }
    }
    return buffer.toString("ascii", offset, offset + len);
};

const readArray = (
    buffer: Buffer,
    struct: Struct,
    offset: number,
    entsize: number,
    num: number
): any[] => {
    let array = [];
    for (let i = 0; i < num; i++) {
        array.push(struct.readContext(buffer, offset + i * entsize, {}).data);
    }
    return array;
};

export const readELF = (buffer: Buffer): ELF => {
    let buildID: string | undefined;
    const sections: ELFSections = {};
    const elf = Elf64_Ehdr.readContext(buffer, 0, {}).data as Elf64Header;
    let sectionHeaders: Elf64SectionHeader[] = readArray(
        buffer,
        Elf64_Shdr,
        elf.e_shoff,
        elf.e_shentsize,
        elf.e_shnum
    );
    const shstrtab = sectionHeaders[elf.e_shstrndx];
    sectionHeaders.forEach((section) => {
        const name = readNullTerminatedString(
            buffer,
            shstrtab.sh_offset + section.sh_name
        );
        if (section.sh_type == SHT_NOTE && name === ".note.gnu.build-id") {
            const note = Elf64_Nhdr.readContext(
                buffer,
                section.sh_offset,
                {}
            ).data as Elf64Note;
            if (note.n_descsz == 20) {
                const buildIDOffset =
                    section.sh_offset + Elf64_Nhdr.SIZE + note.n_namesz;
                buildID = buffer.toString(
                    "hex",
                    buildIDOffset,
                    buildIDOffset + note.n_descsz
                );
            }
        }
        sections[name] = { offset: section.sh_offset, size: section.sh_size };
    });
    return { buildID: buildID, sections: sections };
};
