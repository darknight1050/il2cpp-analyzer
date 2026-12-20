// First: the modules below read process.env when they load.
import "./env";
import http from "http";
import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import fileUpload from "express-fileupload";
import { loadVersions, readVersion } from "./analyzer";
import { downloadPackages } from "./qpackagesDownloader";
import { updateCache } from "./bsquest-so-info";
import router from "./routes/router";

const app = express();

const server = http.createServer(app);

app.set("view engine", "ejs");
app.use("/static", express.static("public"));

app.use(cors());

app.use(
    fileUpload({
        createParentPath: true,
        limits: { fileSize: 128 * 1024 * 1024 },
    })
);

router(app);

app.use(async (err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (err) {
        console.log(err);
        res.status(500).end();
    } else {
        next();
    }
});
let port = process.env.PORT || 5000;

const updatePackages = async () => {
    await updateCache();
    for (const path of await downloadPackages()) {
        readVersion(path);
    }
};

const start = async () => {
    // Wait for all versions to be loaded before starting the server
    await loadVersions();

    server.listen(port, () =>
        console.log(`Server has started on port: ${port}`)
    );

    updatePackages();
    setInterval(updatePackages, 60 * 60 * 1000);
};
start();
