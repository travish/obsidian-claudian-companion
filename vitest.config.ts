import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
	resolve: {
		// The `obsidian` package ships types only, and `electron` isn't installed; tests use small stand-ins.
		alias: {
			obsidian: fileURLToPath(new URL("./test/mocks/obsidian.ts", import.meta.url)),
			electron: fileURLToPath(new URL("./test/mocks/electron.ts", import.meta.url)),
		},
	},
});
