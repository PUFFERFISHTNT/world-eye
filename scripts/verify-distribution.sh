#!/usr/bin/env bash
# Verify a self-contained release from a committed source tree. No deployment.
set -euo pipefail

# Both shipped packages require Node >=22.13 (including the SQLite API).
node --input-type=module -e '
  const [major, minor] = process.versions.node.split(".").map(Number)
  if (major < 22 || (major === 22 && minor < 13)) {
    console.error("Distribution verification requires Node >=22.13; found " + process.version)
    process.exit(1)
  }
'

root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/world-eye-distribution.XXXXXXXX")
trap 'node -e "require(\"node:fs\").rmSync(process.argv[1], {recursive:true,force:true})" "$work"' EXIT
mkdir -p "$work/source" "$work/packages" "$work/installed"

git -C "$root" archive HEAD -- plugin vps persona-memory | tar -xf - -C "$work/source"
plugin="$work/source/plugin"
vps="$work/source/vps"
persona_memory="$work/source/persona-memory"

bash "$vps/scripts/sync-dispatch.sh" "$plugin" --check
for part in plugin vps; do
  (cd "$work/source/$part" && npm pack --ignore-scripts --pack-destination "$work/packages" --json > "$work/$part.json")
done
artifact() {
  node --input-type=module -e '
    import { readFileSync } from "node:fs"
    import { createHash } from "node:crypto"
    import { join } from "node:path"
    const [record, expected, dir] = process.argv.slice(1)
    const [file] = JSON.parse(readFileSync(record, "utf8"))
    if (file.name !== expected || file.filename !== file.id.replace("@", "-") + ".tgz" ||
        !/^[a-z0-9][a-z0-9.-]+\.tgz$/.test(file.filename) ||
        !file.files.some(row => row.path === "LICENSE")) throw Error("unexpected package metadata")
    if (expected === "dsh-world-eye") {
      const paths = new Set(file.files.map(row => row.path))
      for (const path of ["NOTICE.md", "vendor/dsh-video-storyboard/LICENSE", "vendor/dsh-video-storyboard/NOTICE", "lib/vendor/bibibobo.LICENSE", "lib/vendor/dsh-soundtry.LICENSE", "lib/vendor/dsh-soundcheck.LICENSE"]) {
        if (!paths.has(path)) throw Error("missing redistribution notice: " + path)
      }
      if (!paths.has("prompts/persona-core.md")) throw Error("missing cold-install default persona")
    }
    const path = join(dir, file.filename)
    const digest = createHash("sha256").update(readFileSync(path)).digest("hex")
    console.error(digest + "  " + file.filename)
    console.log(path)
  ' "$work/$1.json" "$2" "$work/packages"
}
plugin_pack=$(artifact plugin dsh-world-eye)
vps_pack=$(artifact vps world-eye-server)

(cd "$plugin" && npm ci --ignore-scripts && node --test --test-concurrency=2 test/unit/*.test.mjs)
(cd "$persona_memory" && node --test --test-concurrency=2 test/unit/*.test.mjs)
npm install --prefix "$work/installed" --ignore-scripts --no-save --package-lock=false "$vps_pack" "$plugin_pack"
installed="$work/installed/node_modules/world-eye-server"
# Tests come from the same source revision; the code under test is the installed tarball.
mkdir "$installed/test"
cp "$vps/test/"*.test.mjs "$installed/test/"
unset WORLD_EYE_TEST_KERNEL
(cd "$installed" && WORLD_EYE_REQUIRE_MEMORY_TEST=1 npm test)
