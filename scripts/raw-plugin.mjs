import * as fs from "node:fs/promises";
import * as path from "node:path";

// Normalize checkout-dependent line endings before embedding text in the bundle.
export const rawPlugin = {
	name: "raw",
	setup(build) {
		build.onResolve({ filter: /\?raw$/ }, (args) => ({
			path: path.resolve(args.resolveDir, args.path.replace(/\?raw$/, "")),
			namespace: "raw",
		}));
		build.onLoad({ filter: /.*/, namespace: "raw" }, async (args) => ({
			contents: (await fs.readFile(args.path, "utf8")).replace(/\r\n/g, "\n"),
			loader: "text",
			watchFiles: [args.path],
		}));
	},
};
