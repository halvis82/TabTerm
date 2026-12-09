# Sourced by install.sh before it stages the daemon or changes its LaunchAgent.
prepare_app_bundle() {
  if [ -z "${TABTERM_SIGN_IDENTITY:-}" ] &&
     [ -x "$LAUNCH_NODE" ] &&
     codesign --verify --strict "$APP" >/dev/null 2>&1 &&
     "$LAUNCH_NODE" -e "require('node:sqlite')" >/dev/null 2>&1; then
    # The daemon and its modules live beside the app. Leaving the app in place preserves the
    # exact executable and signature macOS already associates with its privacy permissions.
    echo "  kept the verified TabTerm app and its signing identity"
    return
  fi

  local choice="$STATE/sign-identity" sign_with candidate reply remember=0
  if [ -n "${TABTERM_SIGN_IDENTITY:-}" ]; then
    sign_with="$TABTERM_SIGN_IDENTITY"
    remember=1
  elif [ -s "$choice" ]; then
    sign_with=$(head -1 "$choice")
  else
    sign_with="-"
    candidate=$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/^ *[0-9]*) [0-9A-F]* "\(.*\)"$/\1/p' | head -1 || true)
    if [ -n "$candidate" ] && [ -t 0 ]; then
      printf '  Sign TabTerm with %s? [y/N] ' "$candidate"
      read -r reply
      case "$reply" in [yY]*) sign_with="$candidate" ;; esac
      remember=1
    fi
  fi

  mkdir -p "$LIBEXEC"
  APP_STAGE=$(mktemp -d "$LIBEXEC/.app-install.XXXXXX")
  trap cleanup_app_stage EXIT
  if [ "${TABTERM_COMPANION_UPDATE:-0}" = 1 ]; then
    cp -R "$REPO/dist/TabTerm.app" "$APP_STAGE/TabTerm.app"
  elif ! TABTERM_NODE="$NODE" "$NODE" "$REPO/scripts/build-app-bundle.mjs" \
    --adopt-runtime "$LAUNCH_NODE" --out "$APP_STAGE/TabTerm.app" >/dev/null; then
    if [ ! -e "$APP" ] && [ "$sign_with" = "-" ] && [ -z "${TABTERM_SIGN_IDENTITY:-}" ]; then
      cleanup_app_stage
      trap - EXIT
      APP_STAGE=""
      LAUNCH_NODE="$NODE"
      echo "  WARNING: could not build the app bundle, falling back to $NODE"
      echo '           privacy prompts will say "node" and may repeat'
      return 0
    fi
    return 1
  fi
  xattr -cr "$APP_STAGE/TabTerm.app"
  if ! codesign --force --deep --sign "$sign_with" --identifier com.tabterm.daemon "$APP_STAGE/TabTerm.app"; then
    echo "  ERROR: TabTerm signing failed for '$sign_with'. Check the certificate and its private key." >&2
    return 1
  fi
  codesign --verify --strict "$APP_STAGE/TabTerm.app"
  if [ -z "${TABTERM_SIGN_IDENTITY:-}" ] && [ -n "$IDENTITY_BEFORE" ] &&
     ! codesign --verify --strict -R "$IDENTITY_BEFORE" "$APP_STAGE/TabTerm.app"; then
    echo "  ERROR: The replacement would change TabTerm's signing identity. Choose the signing identity explicitly." >&2
    return 1
  fi
  "$APP_STAGE/TabTerm.app/Contents/MacOS/node" -e "require('node:sqlite')" >/dev/null 2>&1
  if [ "$remember" = 1 ]; then
    mkdir -p "$STATE"
    printf '%s\n' "$sign_with" > "$choice"
  fi
}

cleanup_app_stage() {
  if [ -d "$APP_STAGE/previous.app" ] && [ ! -e "$APP" ]; then
    mv "$APP_STAGE/previous.app" "$APP"
  fi
  rm -rf "$APP_STAGE"
}
