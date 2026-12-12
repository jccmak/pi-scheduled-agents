import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";
import tseslint from "typescript-eslint";

// Approximate the newest community scanner layer. The live scanner additionally
// validates manifest/license and postprocesses recommendation and security findings.
const errors = new Set([
  "no-eval", "no-new-func", "no-unsanitized/method", "no-unsanitized/property", "no-implied-eval", "@typescript-eslint/no-implied-eval", "obsidianmd/regex-lookbehind", "obsidianmd/no-forbidden-elements",
  "eslint-comments/no-unlimited-disable", "eslint-comments/require-description", "eslint-comments/disable-enable-pair", "eslint-comments/no-restricted-disable",
  "obsidianmd/settings-tab/no-manual-html-headings", "obsidianmd/settings-tab/no-problematic-settings-headings", "obsidianmd/sample-names", "obsidianmd/no-sample-code", "obsidianmd/platform", "obsidianmd/no-plugin-as-component", "obsidianmd/detach-leaves", "obsidianmd/no-static-styles-assignment", "obsidianmd/no-view-references-in-plugin", "obsidianmd/no-unsupported-api",
]);
const downgrade = (config) => ({ ...config, ...(config.rules ? { rules: Object.fromEntries(Object.entries(config.rules).map(([name, value]) => {
  const entries = Array.isArray(value) ? [...value] : [value];
  if ((entries[0] === "error" || entries[0] === 2) && !errors.has(name)) entries[0] = "warn";
  return [name, Array.isArray(value) ? entries : entries[0]];
})) } : {}) });
export default defineConfig([
  globalIgnores(["main.js", "node_modules/**", "test/**", "scripts/**", "docs/**", "*.mjs"]),
  { languageOptions: { parserOptions: { projectService: true } } },
  ...obsidianmd.configs.recommended.map(downgrade),
  { files: ["**/*.{ts,js}"], rules: {
    "no-eval": "error", "no-new-func": "error", "no-unsanitized/method": "error", "no-unsanitized/property": "error", "obsidianmd/regex-lookbehind": "error", "obsidianmd/no-forbidden-elements": "error", "@typescript-eslint/no-implied-eval": "error",
    "no-undef": "off", "@typescript-eslint/no-unsafe-member-access": "warn", "@typescript-eslint/no-unsafe-assignment": "warn", "@typescript-eslint/no-unsafe-argument": "warn", "@typescript-eslint/no-unsafe-call": "warn", "@typescript-eslint/no-unsafe-return": "warn",
    "@typescript-eslint/restrict-template-expressions": "off", "@typescript-eslint/no-base-to-string": "off", "import/no-unresolved": "off",
    "obsidianmd/commands/no-command-in-command-id": "warn", "obsidianmd/commands/no-plugin-id-in-command-id": "warn", "obsidianmd/ui/sentence-case": "off", "obsidianmd/ui/sentence-case-json": "off", "obsidianmd/ui/sentence-case-locale-module": "off",
  } },
  { ...tseslint.configs.disableTypeChecked, files: ["pi-ext/**/*.ts"], rules: { ...tseslint.configs.disableTypeChecked.rules, ...Object.fromEntries(Object.keys(obsidianmd.ruleConfigs.recommendedTypeChecked).map((rule) => [rule, "off"])), "@typescript-eslint/no-implied-eval": "off", "no-implied-eval": "error" } },
  { files: ["manifest.json"], rules: { "obsidianmd/validate-manifest": "off" } },
  { linterOptions: { reportUnusedDisableDirectives: "off", reportUnusedInlineConfigs: "off" } },
]);
