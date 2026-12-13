import esbuild from "esbuild";
import process from "process";
import fs from "fs";
import path from "path";
import { builtinModules } from "node:module";
import { deployToVault, readDevVault } from "./scripts/dev-vault.mjs";
import { rawPlugin } from "./scripts/raw-plugin.mjs";

const prod = process.argv[2] === "production";
const root = process.cwd();
// Production builds must never publish into a configured development vault.
const vault = prod ? undefined : readDevVault(root);
const diffLicense = (await fs.promises.readFile(path.join(root, "node_modules/diff/LICENSE"), "utf8")).replace(/\r\n/g, "\n");
const thirdPartyBanner = `/*! Bundled third-party license: diff\n${diffLicense.trim()}\n*/`;

const deployPlugin = {
	name: "development-vault",
	setup(build) {
		build.onLoad({ filter: /[/\\]src[/\\]main\.ts$/ }, async (args) => ({
			contents: await fs.promises.readFile(args.path, "utf8"),
			loader: "ts",
			watchFiles: [path.join(root, "manifest.json"), path.join(root, "styles.css")],
		}));
		build.onEnd((result) => {
			if (result.errors.length) return;
			const { version, changed } = deployToVault(root, vault);
			if (changed) console.log(`Updated ${path.basename(vault)} to ${version}`);
		});
	},
};

const context = await esbuild.context({
	entryPoints: ["src/main.ts"],
	bundle: true,
	external: [
		"obsidian",
		"electron",
		"@codemirror/*",
		"@lezer/*",
		...builtinModules,
		...builtinModules.filter((m) => !m.startsWith("node:")).map((m) => `node:${m}`),
	],
	format: "cjs",
	target: "es2021",
	platform: "node",
	banner: { js: thirdPartyBanner },
	logLevel: "info",
	sourcemap: prod ? false : "inline",
	treeShaking: true,
	outfile: "main.js",
	minify: prod,
	plugins: vault ? [rawPlugin, deployPlugin] : [rawPlugin],
});

if (prod) {
	try {
		await context.rebuild();
	} finally {
		await context.dispose();
	}
} else {
	await context.watch();
}
