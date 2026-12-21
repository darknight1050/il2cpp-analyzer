// Not used: the Firestore backend from before MongoDB. Kept for reference.
// It needs a firebase.json service account file in the project root.

import fs from "fs";
import path from "path";
import { cert, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { analyzeStacktrace } from "../analyzer";

interface CrashSummary {
    crashId: string;
    userId?: string;
    uploadDate?: number;
}

const serviceAccount = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "..", "firebase.json"), "utf8")
);

initializeApp({
    credential: cert(serviceAccount),
});

const firestore = getFirestore();
firestore.settings({ ignoreUndefinedProperties: true });
const crashesCollection = firestore.collection("crashes");

const defaultLimit = 200;

let cachedCrashes: CrashSummary[] = [];

const observer = crashesCollection
    .orderBy("uploadDate", "desc")
    .limit(defaultLimit)
    .onSnapshot(
        (querySnapshot) => {
            cachedCrashes = querySnapshot.docs.map((doc) => {
                let data = cachedCrashes.find(
                    (crash) => crash.crashId === doc.id
                );
                if (data !== undefined) return data;
                let origData = doc.data();
                data = {
                    crashId: doc.id,
                    userId: origData.userId,
                    uploadDate: origData.uploadDate,
                };
                return data;
            });
        },
        (err) => {
            console.log(`Encountered error: ${err}`);
        }
    );

//https://stackoverflow.com/a/1349426
const randomID = (length: number): string => {
    let result = "";
    let characters =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let charactersLength = characters.length;
    for (let i = 0; i < length; i++) {
        result += characters.charAt(
            Math.floor(Math.random() * charactersLength)
        );
    }
    return result;
};

const getAvailableID = async (): Promise<string> => {
    let id;
    do {
        id = randomID(4);
    } while ((await crashesCollection.doc(id).get()).exists);
    return id;
};

export const getCrashes = async (filter: {
    limit?: number;
    userId?: string;
}): Promise<CrashSummary[]> => {
    const limit = filter.limit;
    const userId = filter.userId;
    if (limit == defaultLimit && userId === undefined) {
        return cachedCrashes;
    }
    let statement = crashesCollection
        .orderBy("uploadDate", "desc")
        .select("crashId", "userId", "uploadDate");
    if (limit) {
        try {
            statement = statement.limit(limit);
        } catch (error) {}
    }
    if (userId) statement = statement.where("userId", "==", userId);
    return (await statement.get()).docs.map((doc) => {
        return { ...doc.data(), crashId: doc.id };
    });
};

export const getCrash = async (crashId: string, includeOriginal = false) => {
    let data = (await crashesCollection.doc(crashId).get()).data();
    if (!includeOriginal && data) data.original = undefined;
    return data;
};

interface CrashUpload {
    userId: string;
    stacktrace: string;
    log?: string;
}

export const storeCrash = async (
    crashId: string,
    crash: CrashUpload
): Promise<string> => {
    const write = async (crashId: string, crash: CrashUpload) => {
        crashesCollection.doc(crashId).set({
            userId: crash.userId,
            original: crash.stacktrace,
            stacktrace: await analyzeStacktrace(crash.stacktrace),
            log: crash.log,
            uploadDate: Date.now(),
        });
    };
    write(crashId, crash);
    return crashId;
};

export const uploadCrashNoWait = async (crash: CrashUpload): Promise<string> => {
    const crashId = await getAvailableID();
    storeCrash(crashId, crash);
    return crashId;
};
