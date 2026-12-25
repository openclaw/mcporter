#!/usr/bin/env bash
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
VERSION=$(node -p "require('$ROOT/package.json').version")
TAG="v$VERSION"
EXPECTED_IDENTITY='Developer ID Application: OpenClaw Foundation (FWJYW4S8P8)'

fail() {
  echo "release contract test failed: $*" >&2
  exit 1
}

assert_fails() {
  local output
  output=$(mktemp "${TMPDIR:-/tmp}/mcporter-release-failure.XXXXXX")
  if "$@" >"$output" 2>&1; then
    cat "$output" >&2
    rm -f "$output"
    fail "command unexpectedly succeeded: $*"
  fi
  rm -f "$output"
}

for script in \
  "$ROOT/scripts/codesign-native.sh" \
  "$ROOT/scripts/package-release.sh" \
  "$ROOT/scripts/release.sh" \
  "$ROOT/scripts/check-macos-minimum.sh" \
  "$ROOT/scripts/ensure-rosetta.sh" \
  "$ROOT/scripts/smoke-native.sh" \
  "$ROOT/scripts/verify-release.sh"; do
  bash -n "$script"
done
node --check "$ROOT/scripts/verify-npm-publication.mjs"
plutil -lint "$ROOT/scripts/macos-release.entitlements" >/dev/null

WORK=$(mktemp -d "${TMPDIR:-/tmp}/mcporter-release-contract.XXXXXX")
DIST_BACKUP="$WORK/original-dist"
DIST_EXISTED=0
if [[ -d "$ROOT/dist" ]]; then
  cp -R "$ROOT/dist" "$DIST_BACKUP"
  DIST_EXISTED=1
fi
cleanup() {
  rm -rf "$ROOT/dist"
  if [[ "$DIST_EXISTED" == 1 ]]; then
    cp -R "$DIST_BACKUP" "$ROOT/dist"
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT
MOCK_BIN="$WORK/bin"
MOCK_LOG="$WORK/mock.log"
mkdir -p "$MOCK_BIN"
: >"$MOCK_LOG"
export MCPORTER_TEST_ROOT="$ROOT" MOCK_LOG

cat >"$MOCK_BIN/uname" <<'MOCK'
#!/usr/bin/env bash
case "${1:-}" in
  -s) echo Darwin ;;
  -m) echo arm64 ;;
  *) echo Darwin ;;
esac
MOCK

cat >"$MOCK_BIN/git" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
args=("$@")
while [[ ${#args[@]} -gt 0 ]]; do
  case "${args[0]}" in
    -C|-c) args=("${args[@]:2}") ;;
    *) break ;;
  esac
done
case "${args[*]}" in
  'rev-parse HEAD') echo 0123456789abcdef0123456789abcdef01234567 ;;
  'rev-parse refs/tags/'*'^'{commit'}')
    echo "${MOCK_TAG_COMMIT:-0123456789abcdef0123456789abcdef01234567}"
    ;;
  'status --porcelain --untracked-files=normal')
    [[ "${MOCK_GIT_DIRTY:-0}" == 0 ]] || echo ' M package.json'
    ;;
  'tag -v '* ) [[ "${MOCK_TAG_VERIFY_FAIL:-0}" == 0 ]] ;;
  *) echo "unexpected mock git arguments: ${args[*]}" >&2; exit 64 ;;
esac
MOCK

cat >"$MOCK_BIN/bun" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --version ]]; then
  echo "${MOCK_BUN_VERSION:-1.4.4}"
  exit 0
fi
output=
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --output ]]; then
    output=$2
    shift 2
  else
    shift
  fi
done
[[ -n "$output" ]]
mkdir -p "$(dirname "$output")"
cat >"$output" <<EOF
#!/usr/bin/env bash
[[ "\${1:-}" == --version ]] && echo "$(node -p "require('$MCPORTER_TEST_ROOT/package.json').version")"
EOF
chmod 755 "$output"
MOCK

cat >"$MOCK_BIN/pnpm" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" == --version ]]; then
  echo 10.33.2
  exit 0
fi
printf 'pnpm %s\n' "$*" >>"$MOCK_LOG"
if [[ "${1:-}" == clean ]]; then
  rm -rf "$MCPORTER_TEST_ROOT/dist"
  exit 0
fi
if [[ "${1:-}" == build ]]; then
  version=$(node -p "require('$MCPORTER_TEST_ROOT/package.json').version")
  mkdir -p "$MCPORTER_TEST_ROOT/dist"
  cat >"$MCPORTER_TEST_ROOT/dist/cli.js" <<EOF
#!/usr/bin/env node
if (process.argv[2] === '--version') console.log('$version');
EOF
  chmod 755 "$MCPORTER_TEST_ROOT/dist/cli.js"
  cat >"$MCPORTER_TEST_ROOT/dist/index.js" <<'EOF'
export function callOnce() {}
export function createRuntime() {}
export function createServerProxy() {}
EOF
  printf 'export declare function main(): void;\n' >"$MCPORTER_TEST_ROOT/dist/cli.d.ts"
  printf 'export declare function createRuntime(): void;\n' >"$MCPORTER_TEST_ROOT/dist/index.d.ts"
  exit 0
fi
[[ "${1:-}" == pack ]]
destination=
while [[ $# -gt 0 ]]; do
  if [[ "$1" == --pack-destination ]]; then
    destination=$2
    shift 2
  else
    shift
  fi
done
[[ -n "$destination" ]]
version=$(node -p "require('$MCPORTER_TEST_ROOT/package.json').version")
stage=$(mktemp -d "${TMPDIR:-/tmp}/mcporter-mock-pack.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/package"
cp "$MCPORTER_TEST_ROOT/package.json" "$stage/package/package.json"
cp "$MCPORTER_TEST_ROOT/README.md" "$MCPORTER_TEST_ROOT/LICENSE" "$stage/package/"
cp -R "$MCPORTER_TEST_ROOT/dist" "$stage/package/dist"
mkdir -p "$stage/package/node_modules/@modelcontextprotocol/client"
cat >"$stage/package/node_modules/@modelcontextprotocol/client/package.json" <<'EOF'
{"name":"@modelcontextprotocol/client","main":"index.cjs"}
EOF
cat >"$stage/package/node_modules/@modelcontextprotocol/client/index.cjs" <<'EOF'
class Transport {
  constructor(_url, options) { this.provider = options.authProvider; this.fetch = options.fetch; }
  async start() {}
  async send() {
    const tokens = this.provider.tokens();
    await this.fetch("https://mcp.example.test/mcp", { headers: { authorization: `Bearer ${tokens.access_token}` } });
    await this.provider.onOAuthUnauthorized({ presentedTokens: tokens });
  }
  async close() {}
}
exports.StreamableHTTPClientTransport = Transport;
exports.SSEClientTransport = Transport;
EOF
tar -czf "$destination/mcporter-$version.tgz" -C "$stage" package
MOCK

cat >"$MOCK_BIN/npm" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  install)
    archive=${!#}
    stage=$(mktemp -d "${TMPDIR:-/tmp}/mcporter-mock-install.XXXXXX")
    trap 'rm -rf "$stage"' EXIT
    tar -xzf "$archive" -C "$stage"
    mkdir -p node_modules/mcporter
    cp -R "$stage/package/." node_modules/mcporter/
    ;;
  view)
    case "${3:-}" in
      version) value=${MOCK_NPM_VERSION:-} ;;
      dist.integrity) value=${MOCK_NPM_INTEGRITY:-} ;;
      dist-tags.latest) value=${MOCK_NPM_LATEST:-} ;;
      *) echo "unexpected mock npm view field: ${3:-<missing>}" >&2; exit 64 ;;
    esac
    if [[ -z "$value" ]]; then
      echo 'npm error code E404' >&2
      exit 1
    fi
    node -e '
      const value = process.argv[1];
      const count = Number(process.env.MOCK_NPM_VIEW_COUNT);
      process.stdout.write(JSON.stringify(count ? Array(count).fill(value) : value));
    ' "$value"
    ;;
  *)
    echo "unexpected mock npm arguments: $*" >&2
    exit 64
    ;;
esac
MOCK

cat >"$MOCK_BIN/codesign" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
if [[ " $* " == *' --sign '* ]]; then
  printf 'sign %s\n' "${!#}" >>"$MOCK_LOG"
  exit 0
fi
if [[ "${1:-}" == --verify ]]; then
  if [[ " $* " == *' --check-notarization '* ]]; then
    printf 'notarization-check %s\n' "${!#}" >>"$MOCK_LOG"
    [[ "${MOCK_NOTARIZATION_READY:-1}" == 1 ]]
  fi
  exit
fi
if [[ "${1:-}" == -dvvv ]]; then
  cat >&2 <<'EOF'
Identifier=org.openclaw.mcporter
CodeDirectory v=20500 size=123 flags=0x10000(runtime) hashes=1+7 location=embedded
Authority=Developer ID Application: OpenClaw Foundation (FWJYW4S8P8)
TeamIdentifier=FWJYW4S8P8
Timestamp=09 Jul 2026 at 12:00:00
EOF
  exit 0
fi
if [[ "${1:-}" == -d && " $* " == *' --entitlements :- '* ]]; then
  cat <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>com.apple.security.cs.allow-jit</key><true/>
<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
</dict></plist>
EOF
  exit 0
fi
if [[ "${1:-}" == -d && " $* " == *' -r- '* ]]; then
  cat >&2 <<'EOF'
Executable=/mock/mcporter
designated => identifier "org.openclaw.mcporter" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "FWJYW4S8P8"
EOF
  exit 0
fi
echo "unexpected mock codesign arguments: $*" >&2
exit 64
MOCK

cat >"$MOCK_BIN/ditto" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
: >"${!#}"
MOCK

cat >"$MOCK_BIN/xcrun" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf 'notary-submit\n' >>"$MOCK_LOG"
printf 'notary-args %s\n' "$*" >>"$MOCK_LOG"
printf '{"id":"mock-submission","status":"%s"}\n' "${MOCK_NOTARY_STATUS:-Accepted}"
MOCK

cat >"$MOCK_BIN/lipo" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
case "${!#}" in
  *x86_64*) echo x86_64 ;;
  *) echo arm64 ;;
esac
MOCK

cat >"$MOCK_BIN/otool" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
echo 'cmd LC_BUILD_VERSION'
if [[ "${MOCK_MINOS:-13.0}" != missing ]]; then
  printf 'minos %s\n' "${MOCK_MINOS:-13.0}"
fi
MOCK

cat >"$MOCK_BIN/arch" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
[[ "${1:-}" == -x86_64 ]] && shift
exec "$@"
MOCK

chmod 755 "$MOCK_BIN"/*
export PATH="$MOCK_BIN:$PATH"

"$ROOT/scripts/check-macos-minimum.sh" "$WORK/minimum-fixture"
assert_fails env MOCK_MINOS=27.0 "$ROOT/scripts/check-macos-minimum.sh" "$WORK/minimum-fixture"
assert_fails env MOCK_MINOS=missing "$ROOT/scripts/check-macos-minimum.sh" "$WORK/minimum-fixture"

# Immutable npm metadata mismatches are hard failures, not propagation retries.
mock_integrity=sha512-protected-release
for count in 0 1; do
  MOCK_NPM_VIEW_COUNT="$count" \
  MOCK_NPM_VERSION="$VERSION" \
  MOCK_NPM_INTEGRITY="$mock_integrity" \
  MOCK_NPM_LATEST="$VERSION" \
    node "$ROOT/scripts/verify-npm-publication.mjs" mcporter "$VERSION" "$mock_integrity" >/dev/null
done
assert_fails env \
  MOCK_NPM_VIEW_COUNT=2 \
  MOCK_NPM_VERSION="$VERSION" \
  MOCK_NPM_INTEGRITY="$mock_integrity" \
  MOCK_NPM_LATEST="$VERSION" \
  node "$ROOT/scripts/verify-npm-publication.mjs" mcporter "$VERSION" "$mock_integrity"
assert_fails env \
  MOCK_NPM_VERSION="$VERSION" \
  MOCK_NPM_INTEGRITY="$mock_integrity" \
  MOCK_NPM_LATEST="$VERSION" \
  node "$ROOT/scripts/verify-npm-publication.mjs" mcporter "$VERSION" sha512-mutated
assert_fails env \
  MOCK_NPM_VERSION="$VERSION" \
  MOCK_NPM_INTEGRITY="$mock_integrity" \
  MOCK_NPM_LATEST=0.0.0 \
  node "$ROOT/scripts/verify-npm-publication.mjs" mcporter "$VERSION" "$mock_integrity"

# Ordinary builds never enter signing or notarization code.
MCPORTER_OFFICIAL_RELEASE=0 "$ROOT/scripts/codesign-native.sh" "$WORK/missing"
[[ ! -s "$MOCK_LOG" ]] || fail 'ordinary build invoked release tools'

plain_binary="$WORK/mcporter"
notary_keychain="$WORK/openclaw-release.keychain-db"
printf '#!/usr/bin/env bash\necho %s\n' "$VERSION" >"$plain_binary"
chmod 755 "$plain_binary"
: >"$notary_keychain"
assert_fails env \
MCPORTER_OFFICIAL_RELEASE=1 \
  CODESIGN_IDENTITY="$EXPECTED_IDENTITY" \
  "$ROOT/scripts/codesign-native.sh" "$plain_binary"
[[ ! -s "$MOCK_LOG" ]] || fail 'missing notary profile reached release tools'
assert_fails env \
  MCPORTER_OFFICIAL_RELEASE=1 \
  CODESIGN_IDENTITY='Developer ID Application: Wrong Team (AAAAAAAAAA)' \
  NOTARYTOOL_KEYCHAIN_PROFILE=mock-profile \
  "$ROOT/scripts/codesign-native.sh" "$plain_binary"
[[ ! -s "$MOCK_LOG" ]] || fail 'wrong signing identity reached release tools'

  MCPORTER_OFFICIAL_RELEASE=1 \
  CODESIGN_IDENTITY="$EXPECTED_IDENTITY" \
  NOTARYTOOL_KEYCHAIN_PROFILE=mock-profile \
  NOTARYTOOL_KEYCHAIN="$notary_keychain" \
  "$ROOT/scripts/codesign-native.sh" "$plain_binary"
[[ "$(grep -c '^sign ' "$MOCK_LOG")" == 1 ]] || fail 'mock signing count mismatch'
[[ "$(grep -c '^notary-submit$' "$MOCK_LOG")" == 1 ]] || fail 'mock notary count mismatch'
grep -F -- "--keychain $notary_keychain" "$MOCK_LOG" >/dev/null || fail 'notarytool did not receive the managed keychain path'
[[ "$(grep -c '^notarization-check ' "$MOCK_LOG")" == 1 ]] || fail 'online notarization check count mismatch'

# A dirty source tree and a rejected notarization both fail before output is published.
: >"$MOCK_LOG"
dirty_out="$WORK/dirty-output"
assert_fails env \
  MCP_RUNNER=env \
  MCPORTER_RELEASE_OUT_DIR="$dirty_out" \
  MAC_RELEASE_CODESIGN_IDENTITY="$EXPECTED_IDENTITY" \
  NOTARYTOOL_KEYCHAIN_PROFILE=mock-profile \
  MOCK_GIT_DIRTY=1 \
  "$ROOT/scripts/package-release.sh" "$TAG"
[[ ! -e "$dirty_out" && ! -s "$MOCK_LOG" ]] || fail 'dirty tree produced or signed release output'

rejected_out="$WORK/rejected-output"
assert_fails env \
  MCP_RUNNER=env \
  MCPORTER_RELEASE_OUT_DIR="$rejected_out" \
  MAC_RELEASE_CODESIGN_IDENTITY="$EXPECTED_IDENTITY" \
  NOTARYTOOL_KEYCHAIN_PROFILE=mock-profile \
  MOCK_NOTARY_STATUS=Rejected \
  "$ROOT/scripts/package-release.sh" "$TAG"
[[ ! -e "$rejected_out" ]] || fail 'rejected notarization published release output'

# An affected compiler must stop before building, signing or publishing output.
: >"$MOCK_LOG"
old_bun_out="$WORK/old-bun-output"
assert_fails env \
  MOCK_BUN_VERSION=1.4.3 \
  MCPORTER_RELEASE_OUT_DIR="$old_bun_out" \
  MAC_RELEASE_CODESIGN_IDENTITY="$EXPECTED_IDENTITY" \
  NOTARYTOOL_KEYCHAIN_PROFILE=mock-profile \
  "$ROOT/scripts/package-release.sh" "$TAG"
[[ ! -e "$old_bun_out" && ! -s "$MOCK_LOG" ]] || fail 'affected Bun produced or signed release output'

# The happy path exercises the packager's default runner path, dual builds,
# signing/notary calls, packaging, provenance, basename-only checksums, and the
# token-free exact-inventory verifier.
: >"$MOCK_LOG"
release_out="$WORK/release-output"
env -u MCP_RUNNER \
  MCPORTER_RELEASE_OUT_DIR="$release_out" \
  MAC_RELEASE_CODESIGN_IDENTITY="$EXPECTED_IDENTITY" \
  NOTARYTOOL_KEYCHAIN_PROFILE=mock-profile \
  "$ROOT/scripts/package-release.sh" "$TAG"
[[ "$(grep -c '^sign ' "$MOCK_LOG")" == 2 ]] || fail 'dual-architecture signing count mismatch'
[[ "$(grep -c '^notary-submit$' "$MOCK_LOG")" == 2 ]] || fail 'dual-architecture notarization count mismatch'

expected_inventory=$(printf '%s\n' \
  "mcporter_${VERSION}_darwin_arm64.tar.gz" \
  "mcporter_${VERSION}_darwin_x86_64.tar.gz" \
  "mcporter-${VERSION}.tgz" \
  checksums.txt \
  provenance.json | LC_ALL=C sort)
actual_inventory=$(find "$release_out" -mindepth 1 -maxdepth 1 -exec basename {} \; | LC_ALL=C sort)
[[ "$actual_inventory" == "$expected_inventory" ]] || fail 'release output inventory mismatch'
awk 'NF != 2 || $2 ~ /\// { exit 1 }' "$release_out/checksums.txt" || fail 'checksum contains a path'

# Self-consistent checksums cannot make an affected builder version acceptable.
old_bun_assets="$WORK/old-bun-assets"
cp -R "$release_out" "$old_bun_assets"
node - "$old_bun_assets" <<'NODE'
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const directory = process.argv[2];
const provenancePath = path.join(directory, 'provenance.json');
const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
provenance.builder.bun = '1.4.3';
fs.writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
const digest = crypto.createHash('sha256').update(fs.readFileSync(provenancePath)).digest('hex');
const checksumPath = path.join(directory, 'checksums.txt');
fs.writeFileSync(checksumPath, fs.readFileSync(checksumPath, 'utf8').replace(/^[0-9a-f]{64}  provenance\.json$/m, `${digest}  provenance.json`));
NODE
assert_fails env -u GH_TOKEN -u GITHUB_TOKEN \
  MCPORTER_VERIFY_EXEC_ARCH=all \
  "$ROOT/scripts/verify-release.sh" "$TAG" "$old_bun_assets"

touch "$release_out/unexpected.txt"
assert_fails env -u GH_TOKEN -u GITHUB_TOKEN \
  MCPORTER_VERIFY_EXEC_ARCH=all \
  "$ROOT/scripts/verify-release.sh" "$TAG" "$release_out"
rm "$release_out/unexpected.txt"
assert_fails env GH_TOKEN=x \
  MCPORTER_VERIFY_EXEC_ARCH=all \
  "$ROOT/scripts/verify-release.sh" "$TAG" "$release_out"

cp "$release_out/checksums.txt" "$WORK/checksums.txt"
awk 'NR == 1 { $2 = "dist-bun/" $2 } { print $1 "  " $2 }' \
  "$WORK/checksums.txt" >"$release_out/checksums.txt"
assert_fails env -u GH_TOKEN -u GITHUB_TOKEN \
  MCPORTER_VERIFY_EXEC_ARCH=all \
  "$ROOT/scripts/verify-release.sh" "$TAG" "$release_out"
cp "$WORK/checksums.txt" "$release_out/checksums.txt"

# A package.json-only tarball cannot pass even when its provenance and
# checksums are internally self-consistent.
package_only_out="$WORK/package-only-output"
cp -R "$release_out" "$package_only_out"
package_only_stage="$WORK/package-only-stage"
mkdir -p "$package_only_stage/package"
cp "$ROOT/package.json" "$package_only_stage/package/package.json"
tar -czf "$package_only_out/mcporter-${VERSION}.tgz" -C "$package_only_stage" package/package.json
PACKAGE_ONLY_OUT="$package_only_out" VERSION="$VERSION" node <<'NODE'
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.PACKAGE_ONLY_OUT;
const npmName = `mcporter-${process.env.VERSION}.tgz`;
const sha256 = (name) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, name))).digest('hex');
const provenancePath = path.join(root, 'provenance.json');
const provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
provenance.payloads.find((payload) => payload.name === npmName).sha256 = sha256(npmName);
fs.writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
const names = [
  `mcporter_${process.env.VERSION}_darwin_arm64.tar.gz`,
  `mcporter_${process.env.VERSION}_darwin_x86_64.tar.gz`,
  npmName,
  'provenance.json',
];
fs.writeFileSync(
  path.join(root, 'checksums.txt'),
  `${names.map((name) => `${sha256(name)}  ${name}`).join('\n')}\n`
);
NODE
assert_fails env -u GH_TOKEN -u GITHUB_TOKEN \
  MCPORTER_VERIFY_EXEC_ARCH=all \
  "$ROOT/scripts/verify-release.sh" "$TAG" "$package_only_out"

# Workflow and orchestration boundaries: protected current default branch,
# exact REST inventories, narrow token scope, and serialized publication.
release_workflow="$ROOT/.github/workflows/release-assets.yml"
publish_workflow="$ROOT/.github/workflows/release.yml"
homebrew_workflow="$ROOT/.github/workflows/update-homebrew-tap.yml"
homebrew_wait_script="$WORK/homebrew-wait.sh"
tag_guard_script="$WORK/release-tag-guard.sh"
PUBLISH_WORKFLOW="$publish_workflow" HOMEBREW_WORKFLOW="$homebrew_workflow" HOMEBREW_WAIT_SCRIPT="$homebrew_wait_script" TAG_GUARD_SCRIPT="$tag_guard_script" ruby <<'RUBY'
require 'yaml'

def contract_assert(condition, message)
  return if condition

  warn "release contract test failed: #{message}"
  exit 1
end

def named_step(job, name)
  job.fetch('steps').find { |step| step['name'] == name }
end

def safe_load_yaml(path)
  YAML.safe_load(File.read(path), aliases: true)
end

publish = safe_load_yaml(ENV.fetch('PUBLISH_WORKFLOW'))
publish_jobs = publish.fetch('jobs')
release_job = publish_jobs.fetch('release')
dispatch_inputs = publish.fetch('on', publish[true]).fetch('workflow_dispatch').fetch('inputs')
contract_assert(dispatch_inputs.fetch('dry_run').slice('type', 'default') == { 'type' => 'boolean', 'default' => true }, 'manual release must default to a typed dry run')
contract_assert(release_job['if'] == "${{ github.event_name == 'release' || (github.event_name == 'workflow_dispatch' && !inputs.dry_run) }}", 'publication must exclude dry runs')
release_steps = release_job.fetch('steps')
release_checkout = release_steps.find { |step| step.fetch('uses', '').start_with?('actions/checkout@') }
contract_assert(release_checkout.dig('with', 'ref') == 'refs/tags/${{ steps.release.outputs.tag }}', 'publication must check out the exact tag namespace')
tag_guard = named_step(release_job, 'Validate release tag')
contract_assert(release_steps.index(tag_guard) == release_steps.index(release_checkout) + 1, 'source validation must run before package tooling')
File.write(ENV.fetch('TAG_GUARD_SCRIPT'), tag_guard.fetch('run'))
contract_assert(release_job.dig('outputs', 'source_sha') == '${{ steps.tag.outputs.sha }}', 'source validation must export the frozen revision')
verification_checkout = publish_jobs.fetch('verify-npm').fetch('steps').find { |step| step.fetch('uses', '').start_with?('actions/checkout@') }
contract_assert(verification_checkout.dig('with', 'ref') == '${{ needs.release.outputs.source_sha }}', 'registry verification must use the admitted source revision')
%w[dry-run-source dry-run-native].each do |name|
  job = publish_jobs.fetch(name)
  contract_assert(job['if'] == "${{ github.event_name == 'workflow_dispatch' && inputs.dry_run }}", "#{name} must only run for dry-run dispatches")
  contract_assert(job['permissions'] == { 'contents' => 'read' }, "#{name} must have read-only permissions")
  contract_assert(!job.to_s.match?(/secrets\.|id-token|npm publish|gh release|git tag|workflow run/), "#{name} must not reach publication or signing credentials")
  checkout = job.fetch('steps').find { |step| step.fetch('uses', '').start_with?('actions/checkout@') }
  contract_assert(checkout.dig('with', 'ref') == '${{ github.sha }}' && checkout.dig('with', 'persist-credentials') == false, "#{name} must freeze dispatch source without persisted credentials")
end
contract_assert(publish_jobs.fetch('dry-run-native')['needs'] == 'dry-run-source', 'native rehearsal must follow source validation')
native_step = named_step(publish_jobs.fetch('dry-run-native'), 'Build, pack and smoke-test native binary').fetch('run')
contract_assert(native_step.include?('./scripts/smoke-native.sh'), 'native rehearsal must use the shared smoke check')
native_smoke = File.read(File.expand_path('../../scripts/smoke-native.sh', File.dirname(ENV.fetch('PUBLISH_WORKFLOW'))))
adhoc_signing = 'codesign --force --sign - --identifier org.openclaw.mcporter.dry-run "$binary"'
strict_verification = 'codesign --verify --strict --verbose=2 "$binary"'
contract_assert(native_smoke.include?(adhoc_signing), 'native rehearsal must explicitly ad-hoc sign its own bytes')
contract_assert(native_smoke.index(adhoc_signing) < native_smoke.index(strict_verification), 'native rehearsal must sign before strict verification')
%w[verify-npm dispatch-homebrew].each do |name|
  contract_assert(publish_jobs.fetch(name)['needs'] == 'release', "#{name} must remain downstream of real publication")
end
proof_step = named_step(release_job, 'Verify protected native proof and published assets')
contract_assert(proof_step, 'release proof step is missing')
contract_assert(release_job.dig('permissions', 'actions') == 'read', 'release proof lacks actions: read')
contract_assert(proof_step.dig('env', 'GH_TOKEN') == '${{ github.token }}', 'release proof does not use github.token')
contract_assert(!File.read(ENV.fetch('PUBLISH_WORKFLOW')).include?('HOMEBREW_TAP_TOKEN'), 'release workflow still depends on the Homebrew PAT')

dispatch_job = publish_jobs.fetch('dispatch-homebrew')
dispatch_step = named_step(dispatch_job, 'Dispatch protected Homebrew update')
contract_assert(dispatch_step, 'protected Homebrew dispatch step is missing')
contract_assert(dispatch_job.dig('permissions', 'actions') == 'write', 'same-repository dispatch lacks actions: write')
contract_assert(dispatch_step.dig('env', 'GH_TOKEN') == '${{ github.token }}', 'same-repository dispatch does not use github.token')

homebrew = safe_load_yaml(ENV.fetch('HOMEBREW_WORKFLOW'))
contract_assert(homebrew.dig('permissions', 'actions') == 'read', 'Homebrew proof workflow lacks actions: read')
homebrew_job = homebrew.fetch('jobs').fetch('update-homebrew-tap')
homebrew_proof = named_step(homebrew_job, 'Verify protected release for tap update')
contract_assert(homebrew_proof, 'Homebrew proof step is missing')
contract_assert(homebrew_proof.dig('env', 'GH_TOKEN') == '${{ github.token }}', 'Homebrew same-repository proof does not use github.token')
contract_assert(!homebrew_proof.to_s.include?('HOMEBREW_TAP_TOKEN'), 'Homebrew same-repository proof can access the tap PAT')

pat_value = '${{ secrets.HOMEBREW_TAP_TOKEN }}'
boundary_names = ['Dispatch tap update', 'Wait for tap update']
contract_assert(boundary_names.all? { |name| named_step(homebrew_job, name) }, 'cross-repository Homebrew boundary step is missing')
homebrew_job.fetch('steps').each do |step|
  next unless step.key?('name')

  if boundary_names.include?(step['name'])
    contract_assert(step.fetch('env', {}) == { 'HOMEBREW_TAP_TOKEN' => pat_value }, "#{step['name']} exposes unexpected credentials")
    contract_assert(step.fetch('run', '').include?('test -n "$HOMEBREW_TAP_TOKEN"'), "#{step['name']} does not require the tap PAT")
    contract_assert(step.fetch('run', '').include?('GH_TOKEN="$HOMEBREW_TAP_TOKEN" gh '), "#{step['name']} does not bind the PAT at the cross-repository gh call")
    repo_scope = if step['name'] == 'Wait for tap update'
      'repos/steipete/homebrew-tap/'
    else
      '--repo steipete/homebrew-tap'
    end
    contract_assert(step.fetch('run', '').include?(repo_scope), "#{step['name']} is not scoped to the cross-repository tap")
  else
    contract_assert(!step.to_s.include?('HOMEBREW_TAP_TOKEN'), "#{step['name']} can access the tap PAT outside the cross-repository boundary")
  end
end

wait_step = named_step(homebrew_job, 'Wait for tap update')
wait_run = wait_step.fetch('run')
contract_assert(wait_run.include?('display_title | contains("${{ steps.release.outputs.request_id }}")'), 'tap run discovery is not matched to the dispatch request ID')
contract_assert(wait_run.include?('"repos/steipete/homebrew-tap/actions/runs/$target_run_id"'), 'tap completion proof is not pinned to the discovered run ID')
contract_assert(wait_run.include?('if [[ "$run_conclusion" == success ]]'), 'tap completion proof does not require a successful exact run')
contract_assert(wait_run.include?('if discovered_run_id="$(GH_TOKEN="$HOMEBREW_TAP_TOKEN" gh api'), 'tap run discovery is not protected from set -e API exits')
contract_assert(wait_run.include?('if run_state="$(GH_TOKEN="$HOMEBREW_TAP_TOKEN" gh api'), 'tap run verification is not protected from set -e API exits')
File.write(
  ENV.fetch('HOMEBREW_WAIT_SCRIPT'),
  wait_run.sub('${{ steps.release.outputs.request_id }}', 'release-contract-request')
)
RUBY

(
  export PATH="${PATH#"$MOCK_BIN:"}"
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  export GIT_AUTHOR_NAME='Release test' GIT_COMMITTER_NAME='Release test'
  export GIT_AUTHOR_EMAIL=release@example.com GIT_COMMITTER_EMAIL=release@example.com
  export DEFAULT_BRANCH=main GITHUB_OUTPUT="$WORK/tag-guard-output"
  git init -q --bare "$WORK/tag-guard-origin.git"
  git init -q -b main "$WORK/tag-guard-source"
  cd "$WORK/tag-guard-source"
  printf '%s\n' '{"version":"1.2.3"}' >package.json
  git add package.json
  git commit -qm 'Release source'
  git tag v1.2.3
  git checkout -qb divergent
  printf '%s\n' 'invalid package metadata' >package.json
  git commit -qam 'Off-branch source'
  git tag v1.2.4
  git tag origin/main
  git remote add origin "$WORK/tag-guard-origin.git"
  git push -q origin refs/heads/main --tags

  git checkout -q --detach refs/tags/v1.2.3
  RELEASE_TAG=v1.2.3 bash "$tag_guard_script"
  grep -Fqx "sha=$(git rev-parse HEAD)" "$GITHUB_OUTPUT" || fail 'release guard omitted the admitted commit'
  grep -Fqx 'version=1.2.3' "$GITHUB_OUTPUT" || fail 'release guard omitted the admitted version'

  git checkout -q --detach refs/tags/v1.2.4
  if RELEASE_TAG=v1.2.3 bash "$tag_guard_script" >"$WORK/tag-guard-failure" 2>&1; then
    fail 'release guard accepted a checkout different from the tag'
  fi
  grep -Fq 'Checkout differs from release tag v1.2.3' "$WORK/tag-guard-failure" || fail 'release guard read mismatched source before checking HEAD'
  if RELEASE_TAG=v1.2.4 bash "$tag_guard_script" >"$WORK/tag-guard-failure" 2>&1; then
    fail 'release guard accepted off-branch source using a colliding origin/main tag'
  fi
  grep -Fq 'is not contained in origin/main' "$WORK/tag-guard-failure" || fail 'release guard read off-branch source before checking ancestry'
)

cat >"$MOCK_BIN/gh" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf 'gh-token %s\n' "${GH_TOKEN:-missing}" >>"$MOCK_WAIT_LOG"
printf 'gh-args %s\n' "$*" >>"$MOCK_WAIT_LOG"
[[ "${GH_TOKEN:-}" == tap-token ]]
[[ "${1:-}" == api ]]

if [[ " $* " == *' repos/steipete/homebrew-tap/actions/workflows/update-formula.yml/runs '* ]]; then
  grep -Fq 'contains("release-contract-request")' <<<"$*"
  count_file="$MOCK_WAIT_STATE/discovery-count"
  count=0
  [[ ! -f "$count_file" ]] || count=$(<"$count_file")
  count=$((count + 1))
  printf '%s\n' "$count" >"$count_file"
  case "${MOCK_WAIT_SCENARIO:-success}:$count" in
    success:1) exit 1 ;;
    success:2) exit 0 ;;
    success:*) echo 4242 ;;
    failure:*) echo 4242 ;;
    timeout:*) exit 0 ;;
    *) exit 64 ;;
  esac
  exit 0
fi

if [[ " $* " == *' repos/steipete/homebrew-tap/actions/runs/4242 '* ]]; then
  if [[ "${MOCK_WAIT_SCENARIO:-success}" == failure ]]; then
    printf 'completed\tfailure\n'
    exit 0
  fi
  count_file="$MOCK_WAIT_STATE/proof-count"
  count=0
  [[ ! -f "$count_file" ]] || count=$(<"$count_file")
  count=$((count + 1))
  printf '%s\n' "$count" >"$count_file"
  case "$count" in
    1) exit 1 ;;
    2) printf 'in_progress\t\n' ;;
    *) printf 'completed\tsuccess\n' ;;
  esac
  exit 0
fi

echo "unexpected mock gh arguments: $*" >&2
exit 64
MOCK

cat >"$MOCK_BIN/sleep" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
printf 'sleep %s\n' "$1" >>"$MOCK_WAIT_LOG"
MOCK
chmod 755 "$MOCK_BIN/gh" "$MOCK_BIN/sleep" "$homebrew_wait_script"

# A failed API call and an empty eventual-consistency result must both survive
# set -e. Once discovered, only that exact run can prove successful completion.
wait_state="$WORK/homebrew-wait-success"
wait_log="$WORK/homebrew-wait-success.log"
mkdir -p "$wait_state"
: >"$wait_log"
HOMEBREW_TAP_TOKEN=tap-token \
MOCK_WAIT_SCENARIO=success \
MOCK_WAIT_STATE="$wait_state" \
MOCK_WAIT_LOG="$wait_log" \
  bash "$homebrew_wait_script" >/dev/null
[[ "$(<"$wait_state/discovery-count")" == 3 ]] || fail 'tap wait did not retry transient and empty discovery results'
[[ "$(<"$wait_state/proof-count")" == 3 ]] || fail 'tap wait did not retry transient exact-run verification'
grep -Fq 'repos/steipete/homebrew-tap/actions/runs/4242' "$wait_log" || fail 'tap wait did not verify the discovered run ID'
if grep -Eo 'actions/runs/[0-9]+' "$wait_log" | grep -Fv 'actions/runs/4242' >/dev/null; then
  fail 'tap wait accepted a different run as proof'
fi
[[ "$(grep -c '^sleep ' "$wait_log")" == 4 ]] || fail 'tap wait retry count changed unexpectedly'
[[ "$(sed -n 's/^sleep //p' "$wait_log" | tail -n1)" == 20 ]] || fail 'tap wait backoff did not increase as expected'

# A completed matching run with a non-success conclusion is exact evidence of
# failure and must never be accepted as successful release proof.
wait_state="$WORK/homebrew-wait-failure"
wait_log="$WORK/homebrew-wait-failure.log"
mkdir -p "$wait_state"
: >"$wait_log"
assert_fails env \
  HOMEBREW_TAP_TOKEN=tap-token \
  MOCK_WAIT_SCENARIO=failure \
  MOCK_WAIT_STATE="$wait_state" \
  MOCK_WAIT_LOG="$wait_log" \
  bash "$homebrew_wait_script"
grep -Fq 'repos/steipete/homebrew-tap/actions/runs/4242' "$wait_log" || fail 'tap wait did not inspect the matching failed run'

# A never-visible matching run must stop after the declared attempt bound, and
# the capped backoff must never turn into an unbounded wait.
wait_state="$WORK/homebrew-wait-timeout"
wait_log="$WORK/homebrew-wait-timeout.log"
mkdir -p "$wait_state"
: >"$wait_log"
assert_fails env \
  HOMEBREW_TAP_TOKEN=tap-token \
  MOCK_WAIT_SCENARIO=timeout \
  MOCK_WAIT_STATE="$wait_state" \
  MOCK_WAIT_LOG="$wait_log" \
  bash "$homebrew_wait_script"
[[ "$(<"$wait_state/discovery-count")" == 40 ]] || fail 'tap wait attempt bound changed unexpectedly'
[[ "$(grep -c '^sleep ' "$wait_log")" == 39 ]] || fail 'tap wait timeout sleep bound changed unexpectedly'
[[ "$(sed -n 's/^sleep //p' "$wait_log" | tail -n1)" == 30 ]] || fail 'tap wait backoff cap changed unexpectedly'
! grep -Fq 'actions/runs/' "$wait_log" || fail 'tap wait verified an unmatched run'

assert_fails "$ROOT/scripts/package-release.sh" v1.2.3-rc.1
assert_fails "$ROOT/scripts/verify-release.sh" v1.2.3-rc.1 "$WORK/missing-prerelease-assets"
grep -Fq '[[ "$RELEASE_TAG" =~ ^v[0-9]+[.][0-9]+[.][0-9]+$ ]]' "$release_workflow"
grep -Fq '[[ "$RELEASE_TAG" =~ ^v[0-9]+[.][0-9]+[.][0-9]+$ ]]' "$homebrew_workflow"
grep -Eq 'GITHUB_REF.*expected_ref' "$release_workflow"
grep -Eq 'GITHUB_WORKFLOW_REF.*expected_workflow_ref' "$release_workflow"
grep -Eq 'github.workflow_sha' "$release_workflow"
grep -Eq 'persist-credentials: false' "$release_workflow"
grep -Eq '^    permissions:$' "$release_workflow"
grep -Eq '^      contents: write$' "$release_workflow"
grep -Fq 'GH_TOKEN: ${{ github.token }}' "$release_workflow"
! grep -Eq 'pnpm install' "$release_workflow" || fail 'draft verifier borrows checkout dependencies'
grep -Eq 'releases\?per_page=100' "$release_workflow"
grep -Eq 'draft == true' "$release_workflow"
grep -Eq 'releases/assets/\$asset_id' "$release_workflow"
grep -Eq 'env -u GH_TOKEN -u GITHUB_TOKEN' "$release_workflow"
grep -Eq 'verified-assets.json' "$release_workflow"
grep -Eq 'actions/upload-artifact@' "$release_workflow"
grep -Eq 'schemaVersion: 2' "$release_workflow"
grep -Eq 'arch: process.env.RELEASE_ARCH' "$release_workflow"
[[ "$(grep -Ec '^          GH_TOKEN:' "$release_workflow")" == 1 ]] || fail 'release token scope changed'
! grep -Eq 'secrets\.RELEASE_ASSET_TOKEN' "$release_workflow" || fail 'release verifier uses a persistent secret'
! grep -Eq 'gh release download' "$release_workflow" || fail 'release download bypasses exact REST lookup'

grep -Eq '^  release:$' "$publish_workflow"
grep -Eq '^    types: \[published\]$' "$publish_workflow"
grep -Eq '^  workflow_dispatch:$' "$publish_workflow"
grep -Fq 'npm publish --access public --provenance "$NPM_ARCHIVE"' "$publish_workflow"
grep -Fq 'pnpm check' "$publish_workflow"
grep -Fq 'pnpm test' "$publish_workflow"
grep -Fq 'id-token: write' "$publish_workflow"
grep -Fq 'ACTIONS_ID_TOKEN_REQUEST_URL' "$publish_workflow"
grep -Fq 'workflow run update-homebrew-tap.yml' "$publish_workflow"
grep -Fq 'verify-published-release-proof.mjs' "$publish_workflow"
grep -Fq 'verify-npm-publication.mjs' "$publish_workflow"
grep -Fq 'validate-release-metadata.mjs' "$publish_workflow"
grep -Eq '^  verify-npm:$' "$publish_workflow"
grep -Eq '^  dispatch-homebrew:$' "$publish_workflow"
[[ "$(grep -Ec '^    needs: release$' "$publish_workflow")" == 2 ]] || fail 'npm verification and Homebrew dispatch no longer depend independently on publication'
! grep -Eq 'needs: verify-npm' "$publish_workflow" || fail 'Homebrew dispatch became downstream of npm propagation verification'
! grep -Eq 'secrets\.(NPM_TOKEN|NODE_AUTH_TOKEN)' "$publish_workflow" || fail 'automated release regained a persistent npm token'

! grep -Eq '\bspctl\b' "$ROOT/scripts/codesign-native.sh" "$ROOT/scripts/verify-release.sh" || \
  fail 'standalone CLI verification must not require raw-binary spctl success'
grep -Eq -- '--requirements "=designated => \$REQUIREMENT"' "$ROOT/scripts/codesign-native.sh"
grep -Eq -- '--keychain "\$NOTARYTOOL_KEYCHAIN"' "$ROOT/scripts/codesign-native.sh"
for native_script in "$ROOT/scripts/codesign-native.sh" "$ROOT/scripts/verify-release.sh"; do
  grep -Eq -- '--verify --strict --check-notarization -R=notarized' "$native_script" || \
    fail 'standalone CLI online notarization constraint changed'
done

grep -Eq 'GITHUB_REF.*expected_ref' "$homebrew_workflow"
grep -Eq 'GITHUB_WORKFLOW_REF.*expected_workflow_ref' "$homebrew_workflow"
! grep -Eq '^  release:' "$homebrew_workflow" || fail 'Homebrew workflow regained automatic release trigger'
grep -Eq 'native_verifier_run_id' "$homebrew_workflow"
grep -Eq 'gh run download' "$homebrew_workflow"
grep -Eq 'verified-assets-arm64' "$homebrew_workflow"
grep -Eq 'verified-assets-x86_64' "$homebrew_workflow"
grep -Eq 'native proof artifacts disagree on the verified asset set' "$homebrew_workflow"
grep -Eq 'published asset digest changed after native verification' "$homebrew_workflow"
grep -Fq 'verify-npm-publication.mjs' "$homebrew_workflow"
grep -Eq 'codesign-run --' "$ROOT/scripts/release.sh"
grep -Eq 'command -v mac-release' "$ROOT/scripts/release.sh"
grep -Eq 'MAC_RELEASE_HELPER' "$ROOT/scripts/release.sh"
grep -Eq 'gh run download' "$ROOT/scripts/release.sh"
grep -Eq 'verified-assets-arm64' "$ROOT/scripts/release.sh"
grep -Eq 'verified-assets-x86_64' "$ROOT/scripts/release.sh"
grep -Eq 'native proof artifacts disagree on the verified asset set' "$ROOT/scripts/release.sh"
grep -Eq 'immutable registry metadata' "$ROOT/scripts/release.sh"
grep -Fq 'verify-npm-publication.mjs' "$ROOT/scripts/release.sh"
! grep -Eq '^  all|git push|git tag ' "$ROOT/scripts/release.sh" || fail 'release helper regained combined/tag/push path'
grep -Eq 'pnpm clean' "$ROOT/scripts/package-release.sh"
grep -Eq 'pnpm build' "$ROOT/scripts/package-release.sh"
grep -Eq 'NPM_CONFIG_IGNORE_SCRIPTS=true.*pnpm pack' "$ROOT/scripts/package-release.sh"
grep -Eq 'NPM_CONFIG_IGNORE_SCRIPTS=true.*pnpm publish.*\$npm_archive' "$ROOT/scripts/release.sh"
grep -Eq 'packed npm CLI version mismatch' "$ROOT/scripts/verify-release.sh"
grep -Eq 'packed npm library export is missing' "$ROOT/scripts/verify-release.sh"
grep -Eq 'npm install' "$ROOT/scripts/verify-release.sh"
! grep -Eq 'ROOT/node_modules|ln -s.*node_modules' "$ROOT/scripts/verify-release.sh" || \
  fail 'npm verifier borrows checkout dependencies'

echo "Release contract tests passed for $TAG"
