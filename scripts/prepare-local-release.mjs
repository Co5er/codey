import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, version, sourceSha] = process.argv.slice(2);
if (!checkout || !version || !sourceSha) {
  throw new Error("需要构建仓库、正式版本号和源码提交");
}
const root = resolve(checkout);
const { prepareReleaseVersion } = await import(
  pathToFileURL(join(root, "scripts", "prepare-release-version.mjs")).href
);
const result = await prepareReleaseVersion({ version, source_sha: sourceSha }, root, { staged: true });
console.log(JSON.stringify(result));
