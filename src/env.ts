import path from "path";
import dotenv from "dotenv";

// Loads .env from the project root. Import this first: other modules read
// process.env when they load. src/ and dist/ are both one level below the
// root, so the path is the same for the sources and the build.
dotenv.config({ path: path.join(__dirname, "..", ".env"), quiet: true });
