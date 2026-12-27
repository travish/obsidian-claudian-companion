import esbuild from "esbuild";
import { builtinModules } from "node:module";
import { spawnSync } from "node:child_process";

const watch = process.argv.includes("--watch");

const deployOnRebuild = {
  name: "deploy",
  setup(build) {
    build.onEnd((r) => {
      if (watch && r.errors.length === 0) spawnSync("node", ["scripts/deploy.mjs"], { stdio: "inherit" });
    });
  },
};

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", "@electron/remote", "@codemirror/*", "@lezer/*", ...builtinModules, ...builtinModules.map((m) => `node:${m}`)],
  format: "cjs",
  target: "es2020",
  logLevel: "info",
  sourcemap: watch ? "inline" : false,
  treeShaking: true,
  outfile: "main.js",
  plugins: [deployOnRebuild],
});

if (watch) await ctx.watch();
else { await ctx.rebuild(); await ctx.dispose(); }
