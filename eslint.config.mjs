// Obsidian's own lint rules, the ones the community plugin review runs.
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

// The plugin reads files outside the vault and never writes them (see "file access" in the README).
// Only these calls are allowed, so a new one has to be added here, where a review sees it.
const FS_IMPORTS = "promises|createReadStream|statSync|Dirent";
const FS_CALLS = "stat|lstat|open|readFile|readdir";
const FS_MODULE = "/^(node:)?fs(\\u002fpromises)?$/";
const READ_ONLY = "Outside the vault, the plugin only reads: ";
const noOtherAccess = [
	{ selector: "ImportDeclaration[source.value=/^(node:)?child_process$/]", message: "The plugin runs no programs." },
	{ selector: "ImportExpression", message: "Import modules at the top of the file, where the file access rules see them." },
];
const readOnlyFs = [
	{ selector: `ImportDeclaration[source.value=${FS_MODULE}] > ImportSpecifier[imported.name!=/^(${FS_IMPORTS})$/]`, message: `${READ_ONLY}import only ${FS_IMPORTS} from fs.` },
	{ selector: `ImportDeclaration[source.value=${FS_MODULE}] > :matches(ImportDefaultSpecifier, ImportNamespaceSpecifier)`, message: `${READ_ONLY}import fs functions by name.` },
	{ selector: "ImportDeclaration[source.value=/^(node:)?fs\\u002fpromises$/]", message: 'Use `import { promises as fsp } from "fs"`.' },
	{ selector: `:matches(ExportNamedDeclaration, ExportAllDeclaration)[source.value=${FS_MODULE}]`, message: "Don't re-export fs." },
	{ selector: "ImportSpecifier[imported.name='promises'][local.name!='fsp']", message: "Name it fsp: the file access rules look for that name." },
	{ selector: `MemberExpression[object.name='fsp'][computed=false][property.name!=/^(${FS_CALLS})$/]`, message: `${READ_ONLY}use only fsp.${FS_CALLS}.` },
	{ selector: "MemberExpression[object.name='fsp'][computed=true]", message: "Name the fsp function." },
	{ selector: ":not(MemberExpression, ImportSpecifier) > Identifier[name='fsp']", message: "Call fsp's functions directly." },
	{ selector: "CallExpression[callee.object.name='fsp'][callee.property.name='open']:not([arguments.1.value='r'])", message: `${READ_ONLY}open files with "r".` },
];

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
		files: ["src/**/*.ts"],
		rules: {
			"no-restricted-syntax": [
				"error",
				...noOtherAccess,
				{ selector: `ImportDeclaration[source.value=${FS_MODULE}]`, message: "Only src/data/ reads files outside the vault." },
			],
		},
	},
	{
		files: ["src/data/**/*.ts"],
		rules: { "no-restricted-syntax": ["error", ...noOtherAccess, ...readOnlyFs] },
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
