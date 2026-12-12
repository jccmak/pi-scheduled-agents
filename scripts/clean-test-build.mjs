import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// esbuild does not remove outputs for tests that have been deleted or renamed.
// Clear only its generated test directory so Node never runs stale test files.
const root = fs.realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."));
const testDir = fs.realpathSync(path.join(root, "test"));
if (path.dirname(testDir) !== root) throw new Error("Test directory resolves outside the project root");
const output = path.join(testDir, ".build");
if (fs.existsSync(output) && fs.lstatSync(output).isSymbolicLink()) throw new Error("Refusing to remove a linked test build directory");
fs.rmSync(output, { recursive: true, force: true });
