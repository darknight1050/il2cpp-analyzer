
import fs from "fs";
import fsPath from "path";
import axios from "axios";

interface DownloadedPackage {
    name: string;
    versions: string[];
}

interface PackageVersion {
    version: string;
}

interface PackageConfig {
    config?: {
        info?: {
            additionalData?: {
                debugSoLink?: string;
                staticLinking?: boolean;
            };
        };
    };
}

const versionsPath = "./versions/qpackages";
const baseUrl = "https://qpackages.com/";

const readPackage = (path: string, packageName: string): DownloadedPackage => {
    const pkg: DownloadedPackage = { name: packageName, versions: [] };
    const packagePath = path + "/" + packageName;
    let files = fs.readdirSync(packagePath, { withFileTypes: true });
    
    for (let file of files) {
        if (file.isFile()) {
            pkg.versions.push(fsPath.basename(file.name, fsPath.extname(file.name)));
        }
    }
    return pkg;
}

const readVersionsDir = (path: string): DownloadedPackage[] => {
    const packages: DownloadedPackage[] = [];
    let files = fs.readdirSync(path, { withFileTypes: true });
    for (let file of files) {
        if (file.isDirectory())
            packages.push(readPackage(path, file.name));
    }
    return packages;
}

const getDownloadedPackages = (): DownloadedPackage[] => {
    // Create versions directory if it doesn't exist
    if (!fs.existsSync(versionsPath))
        fs.mkdirSync(versionsPath);

    return readVersionsDir(versionsPath);
}

/**
 * Downloads the debug .so of every qpackages version not downloaded yet.
 * @returns the paths of the newly downloaded files
 */
export const downloadPackages = async (): Promise<string[]> => {
    const newFiles: string[] = [];
    const downloadedPackages = getDownloadedPackages();
    const packages = await axios.get<string[]>(baseUrl)
        .then(res => res.data)
        .catch(e => {
            console.log(baseUrl + ": Error: " + e.message);
        });
    if(packages) {
        //console.log("Got packages");
        //console.log(packages);
        for(let pkg of packages) {
            const downloadedPackage = downloadedPackages.find(downloadedPackage => downloadedPackage.name == pkg);
            const versions = await axios.get<PackageVersion[]>(baseUrl + pkg + "?limit=0")
                .then(res => res.data)
                .catch(e => {
                    console.log(baseUrl + pkg + "?limit=0" + ": Error: " + e.message);
                });
            if(versions) {
                //console.log("Got versions for " + pkg);
                for(let version of versions) {
                    if(!downloadedPackage || !downloadedPackage.versions.includes(version.version)) {
                        //console.log("Version " + version.version + " for " + pkg + " not downloaded yet");
                        if (!fs.existsSync(versionsPath + "/" + pkg))
                            fs.mkdirSync(versionsPath + "/" + pkg);
                        const path = versionsPath + "/" + pkg + "/" + version.version + ".so";
                        const additionalData = await axios.get<PackageConfig>(baseUrl + pkg + "/" + version.version)
                            .then(res => res.data?.config?.info?.additionalData)
                            .catch(e => {
                                console.log(baseUrl + pkg + "/" + version.version + ": Error: ", e.message);
                            }); 
                        if(additionalData) {
                            //console.log("Got version " + version.version + " for " + pkg);
                            const debugSoLink = additionalData.debugSoLink;
                            if(!additionalData.staticLinking && debugSoLink) {
                                await axios.get(debugSoLink, { responseType: "stream" })
                                    .then(res => {
                                        const writer = fs.createWriteStream(path);
                                        return new Promise((resolve, reject) => {
                                            res.data.pipe(writer);
                                            let error: Error | null = null;
                                            writer.on("error", err => {
                                                error = err;
                                                writer.close();
                                                reject(err);
                                            });
                                            writer.on("close", () => {
                                                if (!error) {
                                                    newFiles.push(path);
                                                    console.log("Downloaded version " + version.version + " for " + pkg);
                                                    resolve(true);
                                                } else {
                                                    console.log("Error downloading version " + version.version + " for " + pkg + ": " + error);
                                                }
                                            });
                                        });
                                    })
                                    .catch(e => {
                                        console.log(debugSoLink + ": Error: " + e.message);
                                        console.log("Writing empty version " + version.version + " for " + pkg);
                                                    fs.writeFileSync(path, "");
                                    });
                            } else {
                                console.log("Writing empty version " + version.version + " for " + pkg);
                                fs.writeFileSync(path, "");
                            }
                        } else {
                            console.log("Couldn't get version " + version.version + " for " + pkg);
                        }
                    }
                }
            } else {
                console.log("Couldn't get versions for " + pkg);
            }
        }
    } else {
        console.log("Couldn't get packages");
    }
    return newFiles;
}
