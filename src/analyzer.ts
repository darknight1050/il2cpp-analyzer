import fs from "fs/promises";
import fsPath from "path";
import gc from "expose-gc/function";
import { readELF, type ELFSections } from "./elf/elfparser";
import { searchDWARFLines, type SourceLocation } from "./elf/dwarfparser";
import { downloadIfExists } from "./bsquest-so-info";

const BuildIDTypes = {
    JSON: 1,
    SO: 2,
} as const;

type BuildIDType = (typeof BuildIDTypes)[keyof typeof BuildIDTypes];

interface BuildIDData {
    /** Path below ./versions */
    name: string;
    type: BuildIDType;
    sections?: ELFSections;
}

/** A function in a symbol .json file. Ranges are hex address strings. */
interface JsonFunction {
    sig: string;
    ranges: [string, string][];
}

/** Results for one build id, keyed by the address as given ("0x..."). */
type AnalyzedBuildID =
    | { type: typeof BuildIDTypes.JSON; addresses: Record<string, JsonFunction> }
    | { type: typeof BuildIDTypes.SO; addresses: Record<string, SourceLocation[]> };

/** The parts of a tombstone that splitStacktrace finds. */
export interface AnalyzedStacktrace {
    stack?: string;
    header?: string;
    backtrace?: string;
    registers?: string;
}

const versionsPath = "./versions";
const availableBuildIDs: Record<string, BuildIDData> = {};
const beatSaberVersions: Record<string, string> = {};

const insertAt = (text: string, index: number, insert: string): string =>
    text.slice(0, index) + insert + text.slice(index);

const regexPc =
    /#[0-9]+? +?pc +?(?<address>.{16}) +?\/.+?(?<insertSo>\().*?(?<insertJson>BuildId: )(?<buildID>.{40})\)/dg;

export const readVersion = async (path: string): Promise<void> => {
    const name = path.substring(versionsPath.length + 1);
    try {
        const extension = fsPath.extname(name).substring(1);
        switch (extension) {
            case "json": {
                let buildID: string | undefined = undefined;
                const handle = await fs.open(path);
                const size = 52;
                const { buffer: fastReadBuffer, bytesRead } = await handle.read(
                    Buffer.alloc(size),
                    0,
                    size,
                    0
                );
                const value = fastReadBuffer.toString("utf-8", 0, bytesRead);
                handle.close();
                const buildIDStart = '{"buildID":"';
                if (value.startsWith('{"buildID":"')) {
                    const end = value.indexOf('"', buildIDStart.length);
                    if (end > 0) {
                        buildID = value.substring(buildIDStart.length, end);
                    } else {
                        buildID = value.substring(buildIDStart.length);
                    }
                } else {
                    const buffer = await fs.readFile(path);
                    if (buffer.length > 0) {
                        buildID = JSON.parse(buffer.toString()).buildID;
                        buffer.fill(0);
                    }
                }
                if (buildID !== undefined) {
                    buildID = buildID.toLocaleLowerCase();
                    console.log("Loaded " + name + ": " + buildID);
                    availableBuildIDs[buildID] = {
                        name: name,
                        type: BuildIDTypes.JSON,
                    };
                    if (path.includes("com.beatgames.beatsaber")) {
                        beatSaberVersions[
                            fsPath.basename(path, fsPath.extname(path))
                        ] = buildID;
                    }
                }
                break;
            }
            case "so": {
                const buffer = await fs.readFile(path);
                if (buffer.length == 0) {
                    return;
                }
                const elf = readELF(buffer);
                if (elf.sections && elf.buildID) {
                    console.log("Loaded " + name + ": " + elf.buildID);
                    availableBuildIDs[elf.buildID] = {
                        name: name,
                        sections: elf.sections,
                        type: BuildIDTypes.SO,
                    };
                } else {
                    console.log("Couldn't find .debug section in " + name);
                }
                buffer.fill(0);
                break;
            }
            default: {
                console.log("File has unknown extension: " + name);
                break;
            }
        }
    } catch (e) {
        console.log("Error loading " + name + ": " + e);
    }
    gc();
};

const sleep = (ms: number): Promise<void> => {
    return new Promise((resolve) => setTimeout(resolve, ms));
};

const readVersionsDir = async (path: string): Promise<void> => {
    let files = await fs.readdir(path, { withFileTypes: true });
    const threads: Promise<void>[] = [];
    for (let file of files) {
        if (file.isDirectory()) await readVersionsDir(path + "/" + file.name);
        if (file.isFile()) {
            threads.push(readVersion(path + "/" + file.name));
            await sleep(100);
        }
    }
    await Promise.all(threads);
};

export const loadVersions = async (): Promise<void> => {
    await readVersionsDir(versionsPath);
};

export const getBuildIDs = (): string[] => {
    return Object.values(availableBuildIDs).map((buildID) =>
        buildID.name.substring(
            0,
            buildID.name.length - fsPath.extname(buildID.name).length
        )
    );
};

const analyzeJson = (
    json: { functions: JsonFunction[] },
    addresses: string[]
): Record<string, JsonFunction> => {
    let analyzed: Record<string, JsonFunction> = {};
    let functions = json.functions;
    for (let i = 0; i < functions.length; i++) {
        let func = functions[i];
        let ranges = func.ranges;
        for (let j = 0; j < ranges.length; j++) {
            let range = ranges[j];
            let result = addresses.filter(
                (addr) =>
                    parseInt(range[0], 16) <= Number(addr) &&
                    parseInt(range[1], 16) >= Number(addr)
            );
            if (result.length > 0) {
                result.forEach((addr) => {
                    addresses.splice(addresses.indexOf(addr), 1);
                    analyzed[addr] = func;
                });
                if (addresses.length <= 0) return analyzed;
            }
        }
    }
    return analyzed;
};

const analyzeSo = (
    buffer: Buffer,
    sections: ELFSections,
    addresses: string[]
): Record<string, SourceLocation[]> => {
    return searchDWARFLines(buffer, sections, addresses);
};

/**
 * Looks up the given addresses ("0x...") per build id.
 * @param buildIDs build id -> addresses
 */
const analyzeBuildIDsTyped = async (
    buildIDs: Record<string, string[]>
): Promise<Record<string, AnalyzedBuildID>> => {
    let analyzed: Record<string, AnalyzedBuildID> = {};
    for (const [buildID, addresses] of Object.entries(buildIDs)) {
        try {
            let buildIDData = availableBuildIDs[buildID.toLocaleLowerCase()];
            if (!buildIDData) {
                const path = await downloadIfExists(
                    buildID.toLocaleLowerCase()
                );
                if (path) await readVersion(path);
            }
            buildIDData = availableBuildIDs[buildID.toLocaleLowerCase()];
            if (buildIDData) {
                const buffer = await fs.readFile(versionsPath + "/" + buildIDData.name);
                // An empty file marks a build id that could not be
                // downloaded. Skip it and carry on with the other build ids.
                if (buffer.length == 0) {
                    continue;
                }
                switch (buildIDData.type) {
                    case BuildIDTypes.JSON: {
                        const json = JSON.parse(buffer.toString());
                        analyzed[buildID] = {
                            type: BuildIDTypes.JSON,
                            addresses: analyzeJson(json, addresses),
                        };
                        break;
                    }
                    case BuildIDTypes.SO: {
                        analyzed[buildID] = {
                            type: BuildIDTypes.SO,
                            addresses: analyzeSo(
                                buffer,
                                buildIDData.sections ?? {},
                                addresses
                            ),
                        };
                        break;
                    }
                }
            }
        } catch (e) {
            console.log(e);
        }
    }
    gc();
    return analyzed;
};

/**
 * analyzeBuildIDs in the shape /api/analyze has always returned: per build id,
 * the results keyed by address, plus a `type` key (1 = json, 2 = so).
 */
export const analyzeBuildIDs = async (
    buildIDs: Record<string, string[]>
): Promise<Record<string, Record<string, unknown>>> => {
    const analyzed = await analyzeBuildIDsTyped(buildIDs);
    const result: Record<string, Record<string, unknown>> = {};
    for (const [buildID, { type, addresses }] of Object.entries(analyzed)) {
        result[buildID] = { ...addresses, type };
    }
    return result;
};

/** Adds the symbol names and source locations to a tombstone. */
export const analyzeStacktrace = async (stacktrace: string): Promise<string> => {
    if(!stacktrace.endsWith("\n")) stacktrace += "\n";
    let buildIDs: Record<string, string[]> = {};
    let match;
    while ((match = regexPc.exec(stacktrace))) {
        const buildID = match.groups!.buildID;
        const address = "0x" + match.groups!.address;
        if (!buildIDs[buildID]) buildIDs[buildID] = [];
        buildIDs[buildID].push(address);
    }
    let safetyLoopMax = 1000;
    const analyzed = await analyzeBuildIDsTyped(buildIDs);
    while ((match = regexPc.exec(stacktrace))) {
        if(safetyLoopMax-- <= 0) break;
        const buildID = match.groups!.buildID;
        const address = "0x" + match.groups!.address;
        const analyzedBuildID = analyzed[buildID];
        if (!analyzedBuildID) continue;
        switch (analyzedBuildID.type) {
            case BuildIDTypes.JSON: {
                const result = analyzedBuildID.addresses[address];
                if (!result) break;
                const startAddr = result.ranges.sort(
                    (a, b) => Number(a[0]) - Number(b[0])
                )[0][0];
                const textInsert =
                    "(" + result.sig + "+" + (Number(address) - Number(startAddr)) + ") ";
                const insertPos = match.indices!.groups!.insertJson[0] - 1;
                stacktrace = insertAt(stacktrace, insertPos, textInsert);
                break;
            }
            case BuildIDTypes.SO: {
                const result = analyzedBuildID.addresses[address];
                if (!result) break;
                const insertPos = match.indices!.groups!.insertSo[0];
                const lineStart =
                    stacktrace.lastIndexOf("\n", insertPos) + 1;
                let lineEnd = stacktrace.indexOf("\n", insertPos);
                if(lineEnd == -1) {
                    stacktrace += "\n";
                    lineEnd = stacktrace.indexOf("\n", insertPos);
                }
                lineEnd += 1;
                const spaces = " ".repeat(insertPos - lineStart);
                for (const entry of result) {
                    const textInsert =
                        spaces +
                        entry.file +
                        ":" +
                        entry.line +
                        ":" +
                        entry.column +
                        "\n";
                    stacktrace = insertAt(stacktrace, lineEnd, textInsert);
                    lineEnd += textInsert.length;
                }
                break;
            }
        }
    }
    return stacktrace;
};

/** Beat Saber version -> libil2cpp build id. */
export const getBeatSaberVersions = (): Record<string, string> => {
    return beatSaberVersions;
};

export const getBeatsaberVersionFromBuildId = (
    buildId: string | undefined
): string | undefined => {
    for (const [version, buildID] of Object.entries(beatSaberVersions)) {
        if (buildID == buildId) {
            return version;
        }
    }
    return undefined;
};

// TODO: Replace with something generic
export const getBeatsaberVersionFromStacktrace = (
    stacktrace: string
): string | undefined => {
    // Grab build ids
    let buildIDs: string[] = [];
    let match;
    while ((match = regexPc.exec(stacktrace))) {
        const buildID = match.groups!.buildID;
        if (!buildIDs.includes(buildID)) {
            buildIDs.push(buildID);
        }
    }
    for (const [version, buildID] of Object.entries(beatSaberVersions)) {
        if (buildIDs.includes(buildID)) {
            return version;
        }
    }
    return undefined;
};

/** Split stacktrace into its components */
export const splitStacktrace = (stacktrace: string): AnalyzedStacktrace => {
    let result: AnalyzedStacktrace = {
        header: undefined,
        backtrace: undefined,
        stack: undefined,
        registers: undefined,
    };

    // replace all \r\n with \n if present
    stacktrace = stacktrace.replace(/\r\n/g, "\n");

    // Get positions of points of interest
    const headerStart = stacktrace.indexOf("\nVersion '");
    const headerEnd = stacktrace.indexOf("\n    x0", headerStart);
    const backtracePos = stacktrace.indexOf("\n\nbacktrace:\n");
    const stackPos = stacktrace.indexOf("\nstack:\n");
    // Appears in the stacktrace if we fail to unwind the backtrace (usually when we have BUS_ADRALN)
    const failedToUnwindPos = stacktrace.indexOf("\nFailed to unwind\n");

    // Parse header
    if (headerStart != -1) {
        if (headerEnd != -1) {
            // skip newline
            result.header = stacktrace.substring(headerStart + 1, headerEnd);
        }
    }

    // Parse registers
    if (headerEnd != -1) {
        if (backtracePos != -1) {
            // skip newline and 4 spaces
            result.registers = stacktrace.substring(
                headerEnd + 5,
                backtracePos
            );

            // Remove indentation
            result.registers = result.registers.replace(/    /g, "");
        }
        // The stacktrace does not contain a backtrace, so the registers end with failed to unwind
        else {
            // If we are here then it means that the stacktrace does not contain a backtrace
            if (failedToUnwindPos != -1) {
                result.registers = stacktrace.substring(
                    headerEnd + 5,
                    failedToUnwindPos
                );
            } else if (stackPos == -1) {
                // If we did not find anything after the header then we just get everything after the header
                result.registers = stacktrace.substring(headerEnd + 5);
            }
        }
    }

    // Split stacktrace into its components
    if (backtracePos != -1) {
        // If stack position is not found then backtrace is the last part of the stacktrace
        if (stackPos != -1) {
            // 13 = length of "\n\nbacktrace:\n"
            result.backtrace = stacktrace.substring(
                backtracePos + 13,
                stackPos
            );
        } else {
            result.backtrace = stacktrace.substring(backtracePos + 13);
        }

        // Remove indentation
        result.backtrace = result.backtrace.replace(/      /g, "");
    }

    if (stackPos != -1) {
        result.stack = stacktrace.substring(stackPos + 8);
    } else if (failedToUnwindPos != -1) {
        // If the stack is not here then it means that the stacktrace
        // does not contain a backtrace and we just get everything after failed to unwind

        // 18 = length of "\nFailed to unwind\n"
        result.stack = stacktrace.substring(failedToUnwindPos + 18);
    }

    if (!result.header) {
        throw new Error(
            "Header not found, something is wrong with the stacktrace"
        );
    }
    if (!result.registers) {
        throw new Error(
            "Registers not found, something is wrong with the stacktrace"
        );
    }

    // Validate that the stacktrace is valid
    if (result.registers.length > 800) {
        throw new Error(
            "Something is wrong with the stacktrace, length of registers is too long"
        );
    }
    // Validate that the header is valid
    if (result.header) {
        const pos = stacktrace.indexOf("\nVersion '");
        if (pos == -1) {
            throw new Error(
                "Something is wrong with the stacktrace, header is invalid"
            );
        }
    }

    return result;
};
