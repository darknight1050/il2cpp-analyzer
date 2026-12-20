import _ from "lodash";
import axios from "axios";
import express, { type Express } from "express";
import type { UploadedFile } from "express-fileupload";
import {
    getBuildIDs,
    analyzeBuildIDs,
    analyzeStacktrace,
    readVersion,
} from "../analyzer";
import {
    uploadCrashNoWait,
    validateUpload,
    getCrashes,
    getCrash,
    type CrashFilter,
    type CrashUpload,
} from "../storage/storagePostgres";
import { readELF } from "../elf/elfparser";

const versionsPath = "./versions/uploaded";

export default (app: Express): void => {
    app.get("/api/versions", async (req, res) => {
        res.status(200).json({ versions: getBuildIDs() });
    });

    app.post(
        "/api/analyze",
        express.json({ limit: "32mb" }),
        async (req, res) => {
            if (_.isEmpty(req.body)) {
                res.status(400).json({
                    error: "No body!",
                });
                return;
            }

            const buildIDs = req.body.buildids;
            const hasBuildIDs = !_.isEmpty(buildIDs);

            let stacktrace: string = req.body.stacktrace || "";
            const hasStacktrace = !_.isEmpty(stacktrace);

            const url = req.body.url;
            const hasUrl = !_.isEmpty(url);

            if (hasBuildIDs) {
                res.status(200).json({
                    result: await analyzeBuildIDs(buildIDs),
                });
                return;
            }

            if (hasStacktrace || hasUrl) {
                if (hasUrl) {
                    try {
                        const res = await axios.get<string>(url);
                        stacktrace = res.data;
                        if (
                            !stacktrace.startsWith(
                                "*** *** *** *** *** *** *** *** *** *** *** *** *** *** *** ***"
                            )
                        ) {
                            const regexAndroidRuntime = /E AndroidRuntime:/;
                            const regexCrash = /E CRASH   :/;
                            const regexAt = /at /;
                            let lines = stacktrace
                                .split("\n")
                                .filter(
                                    (line) =>
                                        !regexAt.test(line) &&
                                        (regexAndroidRuntime.test(line) ||
                                            regexCrash.test(line))
                                );
                            stacktrace = "";
                            lines.forEach(
                                (line) => (stacktrace += line + "\n")
                            );
                        }
                    } catch (err) {
                        res.status(400).json({
                            error: "Couldn't load url!",
                        });
                        return;
                    }
                }
                res.status(200).json({
                    stacktrace: await analyzeStacktrace(stacktrace),
                });
                return;
            }

            res.status(400).json({
                error: "No buildids, stacktrace or url!",
            });
        }
    );

    app.get("/api/crashes", async (req, res) => {
        try {
            let result = await getCrashes(req.query as CrashFilter);
            res.status(200).json(result);
        } catch (err) {
            res.status(400).json({ message: (err as Error).message });
        }
    });

    app.get("/api/crashes/:crashId", async (req, res) => {
        if (req.params.crashId === "latest") {
            res.redirect("./" + (await getCrashes({ limit: 1 }))[0].crashId);
            return;
        }
        const crash = await getCrash(
            req.params.crashId,
            String(req.query.original).toLowerCase() === "true" ? true : false
        );
        if (crash) {
            res.status(200).json(crash);
        } else {
            res.status(404).end();
        }
    });

    app.post(
        "/api/upload",
        express.json({ limit: "32mb" }),
        async (req, res) => {
            let code = 400;
            let data: string | undefined;
            if (_.isEmpty(req.body)) {
                data = "No body!";
            } else if (_.isEmpty(req.body.userId)) {
                data = "No userId!";
            } else if (_.isEmpty(req.body.stacktrace)) {
                data = "No stacktrace!";
            } else if ((data = validateUpload(req.body)) === undefined) {
                code = 200;
                data = await uploadCrashNoWait(req.body as CrashUpload);
            }
            res.status(code).setHeader("Content-Type", "text/plain").send(data);
        }
    );

    app.post("/api/uploadDebug", async (req, res) => {
        // express-fileupload gives an array when several files share a name.
        const debugFile = req.files?.debugFile;
        const file: UploadedFile | undefined = Array.isArray(debugFile)
            ? debugFile[0]
            : debugFile;
        if (file) {
            try {
                const elf = readELF(file.data);
                if (
                    elf.buildID &&
                    elf.sections[".debug_info"] &&
                    elf.sections[".debug_abbrev"] &&
                    elf.sections[".debug_str"] &&
                    elf.sections[".debug_line"] &&
                    elf.sections[".debug_ranges"]
                ) {
                    const filePath = versionsPath + "/" + elf.buildID + ".so";
                    file.mv(filePath, (err) => {
                        if (err) return res.status(500).send(err);
                        res.status(200).json({ buildId: elf.buildID });
                        console.log(
                            "File " + file.name + " uploaded to: " + filePath
                        );
                        readVersion(filePath);
                    });
                } else {
                    res.status(400).json({
                        message: "Can't find debug sections!",
                    });
                    return;
                }
            } catch (err) {
                res.status(400).json({ message: "Invalid elf file!" });
                return;
            }
        } else {
            res.status(400).json({ message: "No file!" });
            return;
        }
    });
};
