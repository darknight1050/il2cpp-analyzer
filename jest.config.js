// Tests run on the TypeScript sources. swc only strips the types; type
// checking is `yarn typecheck`.
module.exports = {
    testEnvironment: "node",
    roots: ["<rootDir>/test"],
    transform: {
        "^.+\\.ts$": [
            "@swc/jest",
            { jsc: { parser: { syntax: "typescript" }, target: "es2022" } },
        ],
    },
};
