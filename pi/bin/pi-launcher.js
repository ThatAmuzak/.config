const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { enableCompileCache } = require("node:module");

enableCompileCache();

const packageName = "@earendil-works/pi-coding-agent";
const commandName = "pi";
const agentDir = path.dirname(__dirname);
const installRoot = path.join(agentDir, "install");
const currentFile = path.join(installRoot, "current-version");
const currentVersion = fs.readFileSync(currentFile, "utf8").trim();
if (!currentVersion || currentVersion === "." || currentVersion === ".." || !/^[0-9A-Za-z._+-]+$/.test(currentVersion)) {
	throw new Error(`Managed Pi version file is invalid: ${currentFile}`);
}

const releaseDir = path.join(installRoot, "releases", currentVersion);
const packageDir = path.join(releaseDir, "node_modules", ...packageName.split("/"));
const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
const binPath = typeof packageJson.bin === "string" ? packageJson.bin : packageJson.bin?.[commandName];
if (!binPath) {
	throw new Error(`${packageName} does not declare a ${commandName} bin`);
}
const cliPath = path.resolve(packageDir, binPath);
const cliRelative = path.relative(packageDir, cliPath);
if (cliRelative.startsWith("..") || path.isAbsolute(cliRelative) || !fs.statSync(cliPath).isFile()) {
	throw new Error(`Managed Pi executable is invalid: ${cliPath}`);
}

process.env.PI_MANAGED_INSTALL_ROOT = installRoot;
process.argv[1] = cliPath;

import(pathToFileURL(cliPath).href).catch((error) => {
	console.error(error);
	process.exit(1);
});
