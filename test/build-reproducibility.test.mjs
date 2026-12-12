import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import * as esbuild from "esbuild";
import { rawPlugin } from "../scripts/raw-plugin.mjs";

test("embedded text builds identically from LF and CRLF checkouts", async () => {
	const tempRoot = fs.realpathSync(os.tmpdir());
	const dir = fs.mkdtempSync(path.join(tempRoot, "pi-raw-build-"));
	try {
		const input = path.join(dir, "skill.md");
		const bundle = async (text) => {
			fs.writeFileSync(input, text);
			const result = await esbuild.build({
				stdin: { contents: 'import skill from "./skill.md?raw"; console.log(skill);', resolveDir: dir },
				bundle: true, write: false, format: "cjs", plugins: [rawPlugin],
			});
			return result.outputFiles[0].text;
		};
		assert.equal(await bundle("first\nsecond\n"), await bundle("first\r\nsecond\r\n"));
	} finally {
		if (path.dirname(fs.realpathSync(dir)) !== tempRoot) throw new Error("Unexpected temporary test directory");
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
