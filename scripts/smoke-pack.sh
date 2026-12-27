#!/usr/bin/env bash
# Pack the built package, install it the way users do, and boot the demo.
# Prints only the tarball name on stdout so a release can publish exactly what was tested.
set -euo pipefail

package="$(npm pack --silent | tail -n 1)"
temp="$(mktemp -d)"
trap 'kill "${demo_pid:-}" 2>/dev/null || true; rm -rf "$temp"' EXIT

# Exercise a native-free installation as well as the normal install used in CI.
npm install --registry=https://registry.npmjs.org --prefix "$temp" --omit=optional --no-audit --no-fund "./$package" >&2
cli="$temp/node_modules/.bin/git-history-ui"
version="$(node -p 'require("./package.json").version')"
test "$("$cli" --version)" = "$version"
port="$(node -e "const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => {console.log(s.address().port); s.close()})")"
base="http://127.0.0.1:$port"
HOME="$temp" TMPDIR="$temp" "$cli" --no-open --port "$port" --host 127.0.0.1 demo >"$temp/demo.log" 2>&1 &
demo_pid=$!

for _ in {1..30}; do
  if ! kill -0 "$demo_pid" 2>/dev/null; then break; fi
  if curl --fail --silent "$base/api/health" >/dev/null; then
    node - "$base" "$version" "$demo_pid" <<'NODE'
const assert = require('node:assert/strict');
const [, , base, version, pid] = process.argv;
async function get(path) {
  const response = await fetch(new URL(path, base));
  assert.equal(response.status, 200, path);
  return response;
}
async function json(path) { return (await get(path)).json(); }
(async () => {
  assert.equal((await json('/api/health')).pid, Number(pid));
  assert.equal((await json('/api/version')).version, version);
  const shell = await (await get('/code?pattern=orbit')).text();
  assert.match(shell, /<app-root/);
  for (const ext of ['js', 'css']) {
    const asset = [...shell.matchAll(/(?:href|src)="([^"]+)"/g)].find(([,url]) => url.endsWith('.' + ext));
    assert.ok(asset, 'missing ' + ext);
    const response = await get(asset[1]);
    assert.match(response.headers.get('content-type'), ext === 'js' ? /javascript/ : /text\/css/);
  }
  const {commits} = await json('/api/pickaxe?pattern=timeoutMs');
  assert.equal(commits.length, 1);
  const patch = await json('/api/diff/' + commits[0].hash + '/file?path=src%2Fapi%2Fclient.ts');
  assert.match(patch.changes, /\+export const timeoutMs/);
  const range = await json('/api/range-diff/files?from=feature%2Ftimeline&to=main');
  assert.ok(range.files.some(f => f.oldFile === 'src/core.ts' && f.file === 'src/domain/orbit.ts'));
})().catch(error => { console.error(error); process.exitCode = 1; });
NODE
    echo "$package"
    exit 0
  fi
  sleep 1
done
cat "$temp/demo.log" >&2
exit 1
