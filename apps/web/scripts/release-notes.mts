import { compareVersions, parseVersion } from "../../../packages/server/src/release-version.ts";
import { whatsNew } from "../src/whats-new.ts";

const tag = process.argv[2];
if (!tag) {
  console.error(
    "用法：node --experimental-strip-types apps/web/scripts/release-notes.mts <版本号>",
  );
  process.exitCode = 1;
} else {
  const version = parseVersion(tag);
  const release = whatsNew.find(({ version: entryVersion }) => {
    const entry = parseVersion(entryVersion);
    return !!version && !!entry && compareVersions(version, entry) === 0;
  });
  for (const { title, detail } of release?.items ?? [])
    console.log(`- **${title}**${detail ? `：${detail}` : ""}`);
}
