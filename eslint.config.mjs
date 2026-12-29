// Obsidian's own lint rules, the ones the community plugin review runs.
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
	// Build output and Node scripts are not plugin code.
	globalIgnores(["node_modules", "main.js", "esbuild.config.mjs", "scripts", "CHANGELOG.md"]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.mjs", "commitlint.config.mjs", "vitest.config.ts"],
				},
			},
		},
	},
	{
		// The community review forbids require(); obsidianmd's own config turns this rule off.
		files: ["**/*.ts"],
		rules: { "@typescript-eslint/no-require-imports": "error" },
	},
	{
		// Tests mock Node and Obsidian freely; the community review doesn't lint them.
		files: ["test/**"],
		rules: {
			"@typescript-eslint/no-explicit-any": "off",
			"@typescript-eslint/no-unsafe-argument": "off",
			"@typescript-eslint/no-unsafe-assignment": "off",
			"@typescript-eslint/no-unsafe-call": "off",
			"@typescript-eslint/no-unsafe-member-access": "off",
			"@typescript-eslint/no-unsafe-return": "off",
		},
	},
]);
