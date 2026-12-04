import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import nextConfig from "../next.config.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const assetsDir = join(root, "public", "generated");
const maxTotalBytes = 17_000_000;
const maxFileBytes = 600_000;
const generatedImageUrl = /\/generated\/([\w.-]+\.(?:avif|gif|jpe?g|png|svg|webp))\b/gi;
const sourceExtensions = new Set([".css", ".js", ".jsx", ".mjs", ".sql", ".ts", ".tsx"]);

function listFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

function findGeneratedReferences(directories) {
  return directories.flatMap((directory) => (
    listFiles(join(root, directory))
      .filter((path) => sourceExtensions.has(extname(path)))
      .flatMap((path) => (
        [...readFileSync(path, "utf8").matchAll(generatedImageUrl)]
          .map(([, name]) => ({ name, source: relative(root, path) }))
      ))
  ));
}

test("generated media fits the total and per-file budgets", () => {
  const assets = listFiles(assetsDir).map((path) => ({
    name: relative(assetsDir, path),
    bytes: statSync(path).size,
  }));
  const bytes = assets.reduce((total, asset) => total + asset.bytes, 0);
  const oversized = assets.filter((asset) => asset.bytes > maxFileBytes);

  assert.deepEqual(oversized, [], "Compress oversized generated images before bundling them.");
  assert.ok(bytes <= maxTotalBytes, `Generated media uses ${bytes} bytes (budget ${maxTotalBytes}).`);
});

test("app and seed references still resolve to bundled generated images", async () => {
  const assets = new Set(readdirSync(assetsDir));
  const appReferences = findGeneratedReferences(["app", "components", "lib"]);
  const seedReferences = findGeneratedReferences(["supabase"]);
  const { fallback } = await nextConfig.rewrites();

  assert.ok(appReferences.length > 0);
  assert.ok(seedReferences.length > 0);
  assert.ok(fallback.some(({ source, destination }) => (
    source === "/generated/:name([a-z0-9-]+).png" && destination === "/generated/:name.webp"
  )), "Persisted generated PNG URLs must still resolve through Next.js.");

  const missing = [...appReferences, ...seedReferences].filter(({ name }) => {
    if (assets.has(name)) return false;
    return !/^[a-z0-9-]+\.png$/.test(name) || !assets.has(name.replace(/\.png$/, ".webp"));
  });

  assert.deepEqual(missing, [], "Every generated image reference must resolve to a bundled asset.");
});
