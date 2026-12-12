import fs from "node:fs";

const packageFile = new URL("../package.json", import.meta.url);
const manifestFile = new URL("../manifest.json", import.meta.url);
const versionsFile = new URL("../versions.json", import.meta.url);
const { version } = JSON.parse(fs.readFileSync(packageFile, "utf8"));
const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
const versions = JSON.parse(fs.readFileSync(versionsFile, "utf8"));

manifest.version = version;
versions[version] = manifest.minAppVersion;
fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
fs.writeFileSync(versionsFile, `${JSON.stringify(versions, null, 2)}\n`);
