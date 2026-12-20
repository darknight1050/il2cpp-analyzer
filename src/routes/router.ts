import type { Express } from "express";
import api from "./api";
import render from "./render";

export default (app: Express): void => {
    api(app);
    render(app);
};
