import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const root = new URL("../", import.meta.url);
const dist = fileURLToPath(new URL("dist-overlay/", root));
async function footprint() {
  const files = (await readdir(dist, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
    .map((entry) => relative(dist, join(entry.parentPath, entry.name)).split(sep).join("/")).sort();
  const assets = [];
  for (const name of files) {
    const bytes = await readFile(join(dist, name));
    assets.push({ name, bytes: bytes.length, gzipBytes: gzipSync(bytes, { level: 9 }).length });
  }
  const total = assets.reduce((sum, asset) => ({
    bytes: sum.bytes + asset.bytes, gzipBytes: sum.gzipBytes + asset.gzipBytes,
  }), { bytes: 0, gzipBytes: 0 });
  const binaries = {};
  for (const name of ["codey", "codey-fastctx"]) {
    try {
      const suffix = process.platform === "win32" ? ".exe" : "";
      const info = await stat(new URL(`target/release/${name}${suffix}`, root));
      binaries[name] = { bytes: info.size, mtimeIso: info.mtime.toISOString() };
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      binaries[name] = { bytes: null, mtimeIso: null };
    }
  }
  return { assets, total, binaries };
}
try {
  console.log(JSON.stringify(await footprint(), null, 2));
} catch {
  console.error(JSON.stringify({ error: "unreadable_build_output" }));
  process.exitCode = 1;
}
