import fs from "fs";
import axios from "axios";

/** so-info.json: build id -> download url -> what that file contains. */
type SoInfo = Record<string, Record<string, { stripped?: boolean; debug?: boolean }>>;

const versionsPath = "./versions/bsquest";
const url = "https://mods.bsquest.xyz/so-info.json";

const availableBuildIDs: Record<string, string> = {};

export const updateCache = async (): Promise<void> => {
    if (!fs.existsSync(versionsPath)) fs.mkdirSync(versionsPath);
    const buildIDs = await axios
        .get<SoInfo>(url)
        .then((res) => res.data)
        .catch((e) => {
            console.log(url + ": Error: " + e.message);
        });
    if (buildIDs) {
        for (let buildID of Object.keys(buildIDs)) {
            for (let url of Object.keys(buildIDs[buildID])) {
                let so = buildIDs[buildID][url];
                if (!so.stripped && so.debug) {
                    availableBuildIDs[buildID.toLocaleLowerCase()] = url;
                }
            }
        }
    }
};

/** Downloads the .so for a build id, if so-info lists one with debug info. */
export const downloadIfExists = async (
    buildID: string
): Promise<string | undefined> => {
    const url = availableBuildIDs[buildID];
    if (url) {
        const path = versionsPath + "/" + buildID + ".so";
        await axios
            .get(url, { responseType: "stream" })
            .then((res) => {
                const writer = fs.createWriteStream(path);
                return new Promise((resolve, reject) => {
                    res.data.pipe(writer);
                    let error: Error | null = null;
                    writer.on("error", (err) => {
                        error = err;
                        writer.close();
                        reject(err);
                    });
                    writer.on("close", () => {
                        if (!error) {
                            console.log(
                                "Downloaded buildID " + buildID + " from " + url
                            );
                            resolve(true);
                        } else {
                            console.log(
                                "Error downloading buildID " +
                                    buildID +
                                    " from " +
                                    url +
                                    ": " +
                                    error
                            );
                        }
                    });
                });
            })
            .catch((e) => {
                console.log(url + ": Error: " + e.message);
                console.log("Writing empty buildID " + buildID);
                fs.writeFileSync(path, "");
            });
        return path;
    }
    return undefined;
};
