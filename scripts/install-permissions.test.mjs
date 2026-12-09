import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Exercise the actual informational lookup under the installer's strict shell options.
// A function substitutes for sqlite3 so no system permission database is accessed.
it.each([
  [1, ''],
  [0, '1'],
])('continues installation when the permission lookup exits %s', (code, result) => {
  const installer = readFileSync(new URL('./install.sh', import.meta.url), 'utf8');
  const lookup = installer.match(/ {2}HAD_FDA=\$\(sqlite3[\s\S]*?\)\n/)?.[0];
  expect(lookup).toBeTruthy();
  const root = mkdtempSync(join(tmpdir(), 'tabterm-install-permissions-'));
  try {
    const script = join(root, 'probe.sh');
    writeFileSync(
      script,
      `set -euo pipefail
sqlite3() { printf '%s' '${result}'; return ${code}; }
${lookup}
printf 'continued:%s' "$HAD_FDA"
`,
    );
    expect(execFileSync('/bin/bash', [script], { encoding: 'utf8' })).toBe(`continued:${result}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each([false, true])(
  'preserves an installed signed bundle when explicit replacement is %s',
  (replace) => {
    const root = mkdtempSync(join(tmpdir(), 'tabterm-signing-'));
    try {
      const script = join(root, 'probe.sh');
      const helper = new URL('./install-app.sh', import.meta.url).pathname;
      writeFileSync(
        script,
        `set -euo pipefail
root="$1"
LIBEXEC="$root/installed"
STATE="$root/state"
REPO="$root/source"
APP="$LIBEXEC/TabTerm.app"
LAUNCH_NODE="$APP/Contents/MacOS/node"
APP_STAGE=""
IDENTITY_BEFORE='original requirement'
TABTERM_COMPANION_UPDATE=1
mkdir -p "$(dirname "$LAUNCH_NODE")" "$REPO/dist/TabTerm.app"
printf '#!/bin/sh\\nexit 0\\n' > "$LAUNCH_NODE"
chmod +x "$LAUNCH_NODE"
printf '%s' original > "$APP/signature"
codesign() {
  case "$1" in
    --verify) return 0 ;;
    --force) printf 'signing attempted\\n'; return 1 ;;
  esac
}
xattr() { return 0; }
source "$2"
${replace ? 'TABTERM_SIGN_IDENTITY=missing-certificate' : ''}
prepare_app_bundle
printf 'preserved\\n'
`,
      );
      if (replace) {
        expect(() => execFileSync('/bin/bash', [script, root, helper], { stdio: 'pipe' })).toThrow(
          /TabTerm signing failed/,
        );
      } else {
        expect(execFileSync('/bin/bash', [script, root, helper], { encoding: 'utf8' })).toMatch(
          /kept the verified TabTerm app.*\npreserved/,
        );
      }
      expect(readFileSync(join(root, 'installed/TabTerm.app/signature'), 'utf8')).toBe('original');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
