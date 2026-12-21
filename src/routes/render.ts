import type { Express } from "express";
import { getBeatSaberVersions } from "../analyzer";
import { getCrashes } from "../storage/storagePostgres";

/** Temporary array for game versions */
let bsVersions: { name: string; value: string }[] = [];

function ShortenGameVersion(version: string): string {
    const regex = /(\_\d*)/g;
    // Remove the _ and the number
    return version.replace(regex, "");
}

export default (app: Express): void => {
    app.get("/", async (req, res) => {
        res.render("index");
    });

    app.get("/uploadDebug", async (req, res) => {
        res.render("uploadDebug");
    });

    app.get("/crashes", async (req, res) => {
        // Get game version for select
        if (bsVersions.length === 0) {
            const versions = getBeatSaberVersions();
            if (Object.keys(versions).length !== 0) {
                for (const [version, buildID] of Object.entries(versions)) {
                    bsVersions.unshift({
                        name: ShortenGameVersion(version),
                        value: version,
                    });
                }
            }
            // Sort by name
            bsVersions = bsVersions.sort((a, b) =>
                b.name.localeCompare(a.name)
            );
        }

        res.render("crashes", {
            bsVersions,
            queryParams: req.query,
        });
    });

    app.get("/crashes/:crashId", async (req, res) => {
        if (req.params.crashId === "latest") {
            res.redirect("./" + (await getCrashes({ limit: 1 }))[0].crashId);
            return;
        }
        res.render("crash", { crashId: req.params.crashId });
    });
};
