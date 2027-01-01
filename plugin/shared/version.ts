// The daemon bundles only client/, server/ and shared/, and gives a bundled server no file path, so package.json cannot be read at run time. tests/about.test.ts keeps `version` equal to package.json and package-lock.json.
// Only a release changes these. Raise `updated` (the day this version was made, YYYY-MM-DD) together with `version`.
export const version = "1.0.0-beta.3";
export const updated = "2026-12-31";
