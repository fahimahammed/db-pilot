#!/usr/bin/env bash
#
# dbpilot remote installer — installs the dbpilot CLI on an Ubuntu server.
#
# Release host: https://get-dbpilot.fahimahammed.tech
#   /install.sh                  latest installer (tracks newest release)
#   /<version>/install.sh        pinned installer (immutable per release)
#   /<version>/dbpilot-<version>.tgz + SHA256SUMS
#
# Usage:
#   curl -fsSL https://get-dbpilot.fahimahammed.tech/install.sh | sudo bash -s -- --version 0.1.0
#   curl -fsSL https://get-dbpilot.fahimahammed.tech/0.1.0/install.sh -o /tmp/dbpilot-install.sh
#   sha256sum /tmp/dbpilot-install.sh   # compare with published SHA256SUMS, then:
#   sudo bash /tmp/dbpilot-install.sh --version 0.1.0
#   curl -fsSL https://get-dbpilot.fahimahammed.tech/install.sh | sudo bash -s -- --check
#   curl -fsSL https://get-dbpilot.fahimahammed.tech/install.sh | sudo bash -s -- --uninstall
#
# The installer ONLY installs the CLI binary. It never:
#   - writes ~/.dbpilot or any operator state (`dbpilot init` does that),
#   - performs SSH, provisions hosts, or touches credentials.
#
# Env overrides (all optional):
#   DBPILOT_PACKAGE            npm package, default "dbpilot"
#                              (use "@your-scope/dbpilot" once the scope is decided)
#   DBPILOT_VERSION            exact version (e.g. 0.1.0) or "latest" (default)
#   DBPILOT_TARBALL_URL        install from a tarball file/URL instead of the registry
#   DBPILOT_SHA256             required when DBPILOT_TARBALL_URL is set; expected sha256
#   DBPILOT_PREFIX             install prefix, default /usr/local (npm -g root is derived)
#   DBPILOT_SKIP_NODE=1        do not install/upgrade Node.js (fail if unsuitable)
#   DBPILOT_ALLOW_UNQUALIFIED=1  proceed on non-Ubuntu / untested arch (not for qualification)
#   DBPILOT_NONINTERACTIVE=1   same as --yes (default when stdin is not a TTY, e.g. curl|bash)
#
set -euo pipefail

VERSION_DEFAULT="latest"
PACKAGE_DEFAULT="dbpilot"
PREFIX_DEFAULT="/usr/local"

PACKAGE="${DBPILOT_PACKAGE:-$PACKAGE_DEFAULT}"
REQUESTED_VERSION="${DBPILOT_VERSION:-$VERSION_DEFAULT}"
TARBALL_URL="${DBPILOT_TARBALL_URL:-}"
TARBALL_SHA256="${DBPILOT_SHA256:-}"
PREFIX="${DBPILOT_PREFIX:-$PREFIX_DEFAULT}"
SKIP_NODE="${DBPILOT_SKIP_NODE:-0}"
ALLOW_UNQUALIFIED="${DBPILOT_ALLOW_UNQUALIFIED:-0}"

ACTION="install"
ASSUME_YES=0
DRY_RUN=0
if [[ "${DBPILOT_NONINTERACTIVE:-}" == "1" ]]; then ASSUME_YES=1; fi
if [[ ! -t 0 ]]; then ASSUME_YES=1; fi # piped stdin (curl|bash): never prompt

log()  { printf 'dbpilot-install: %s\n' "$*" >&2; }
warn() { printf 'dbpilot-install: WARNING: %s\n' "$*" >&2; }
die()  { printf 'dbpilot-install: ERROR: %s\n' "$*" >&2; exit "${2:-1}"; }

usage() {
  cat <<'EOF'
Usage: install.sh [options]

Installs the dbpilot CLI system-wide from the npm registry (or a tarball).

Options:
  --version <x.y.z|latest>  CLI version to install (default: latest; exact pin recorded)
  --package <name>          npm package (default: dbpilot)
  --tarball <url|path>      install from a release tarball instead of the registry
  --checksum <sha256>       expected sha256 of the tarball (required with --tarball)
  --prefix <dir>            install prefix (default: /usr/local)
  --yes                     assume yes, never prompt (default when piped)
  --dry-run                 print the plan and exit without changing anything
  --check                   verify an existing installation (no network, no changes)
  --uninstall               remove the CLI (never touches ~/.dbpilot state)
  -h, --help                this text

Env equivalents: DBPILOT_VERSION, DBPILOT_PACKAGE, DBPILOT_TARBALL_URL,
DBPILOT_SHA256, DBPILOT_PREFIX, DBPILOT_SKIP_NODE=1,
DBPILOT_ALLOW_UNQUALIFIED=1 (testing only, never for qualification).
EOF
}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "required command '$1' not found. Install it and retry."
}

# Who will own ~/.dbpilot? The invoking (non-root) user when run via sudo.
target_user() {
  if [[ -n "${SUDO_USER:-}" ]]; then printf '%s' "$SUDO_USER"; else id -un; fi
}

target_home() {
  local user="$1" home=""
  home="$(eval echo "~$user" 2>/dev/null || true)"
  if [[ -z "$home" || "$home" == "~"* ]]; then
    die "cannot resolve home directory for user '$user'."
  fi
  printf '%s' "$home"
}

as_target() {
  # Run a command as the invoking user (so root-owned sudo never
  # creates root-owned state files). Usage: as_target env K=V... cmd...
  local user="$1"; shift
  if [[ "$(id -u)" -eq 0 && "$user" != "root" ]]; then
    sudo -u "$user" "$@"
  else
    "$@"
  fi
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)   REQUESTED_VERSION="${2:?--version needs a value}"; shift 2 ;;
      --package)   PACKAGE="${2:?--package needs a value}"; shift 2 ;;
      --tarball)   TARBALL_URL="${2:?--tarball needs a value}"; shift 2 ;;
      --checksum)  TARBALL_SHA256="${2:?--checksum needs a value}"; shift 2 ;;
      --prefix)    PREFIX="${2:?--prefix needs a value}"; shift 2 ;;
      --yes)       ASSUME_YES=1; shift ;;
      --dry-run)   DRY_RUN=1; shift ;;
      --check)     ACTION="check"; shift ;;
      --uninstall) ACTION="uninstall"; shift ;;
      -h|--help)   usage; exit 0 ;;
      *) die "unknown option '$1'. See --help." 2 ;;
    esac
  done
  if [[ -n "$TARBALL_URL" && -z "$TARBALL_SHA256" ]]; then
    die "refusing tarball install without a checksum. Pass --checksum <sha256>." 2
  fi
}

# --- platform ---------------------------------------------------------------

detect_platform() {
  OS_ID="unknown"; OS_VERSION="unknown"; ARCH_MAPPED="unknown"
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    . /etc/os-release
    OS_ID="${ID:-unknown}"; OS_VERSION="${VERSION_ID:-unknown}"
  fi
  local machine=""; machine="$(uname -m)"
  case "$machine" in
    x86_64)  ARCH_MAPPED="x64" ;;
    aarch64|arm64) ARCH_MAPPED="arm64" ;;
    *) ARCH_MAPPED="$machine" ;;
  esac
}

gate_platform() {
  detect_platform
  if [[ "$OS_ID" != "ubuntu" ]]; then
    if [[ "$ALLOW_UNQUALIFIED" == "1" ]]; then
      warn "non-Ubuntu host ($OS_ID $OS_VERSION). Continuing only because DBPILOT_ALLOW_UNQUALIFIED=1; not for qualification."
      return 0
    fi
    die "unsupported host: '$OS_ID $OS_VERSION' ($(uname -s)/$(uname -m)). The installer targets Ubuntu servers. Refusing."
  fi
  case "$OS_VERSION" in
    24.04) log "host: Ubuntu $OS_VERSION ($ARCH_MAPPED) — qualified lane." ;;
    22.04|26.04)
      warn "host: Ubuntu $OS_VERSION ($ARCH_MAPPED) is not the first qualification lane (24.04). CLI install proceeds; MongoDB qualification is separate."
      ;;
    *)
      if [[ "$ALLOW_UNQUALIFIED" == "1" ]]; then
        warn "untested Ubuntu $OS_VERSION. Continuing only because DBPILOT_ALLOW_UNQUALIFIED=1."
      else
        die "untested Ubuntu $OS_VERSION. Set DBPILOT_ALLOW_UNQUALIFIED=1 to proceed at your own risk (not for qualification)."
      fi
      ;;
  esac
  case "$ARCH_MAPPED" in
    x64|arm64) ;;
    *) die "unsupported architecture '$(uname -m)'. Supported: x86_64, aarch64/arm64." ;;
  esac
}

# --- node -------------------------------------------------------------------

node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  local v=""; v="$(node --version 2>/dev/null || true)" # v26.x.y
  [[ "$v" =~ ^v26\. ]] || return 1
  return 0
}

ensure_node() {
  if node_ok; then log "node: $(node --version) — satisfies >=26 <27."; return 0; fi
  if [[ "$SKIP_NODE" == "1" ]]; then
    die "node 26 LTS not found ($(command -v node || echo none) $(node --version 2>/dev/null || echo none)). Install Node.js 26 or unset DBPILOT_SKIP_NODE."
  fi
  need_cmd apt-get; need_cmd curl
  log "installing Node.js 26 LTS via NodeSource (apt)..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends ca-certificates curl gnupg
  curl -fsSL https://deb.nodesource.com/setup_26.x | bash -
  apt-get install -y --no-install-recommends nodejs
  node_ok || die "node 26 installation failed (got: $(node --version 2>/dev/null || echo none))."
  log "node: $(node --version) installed."
}

# --- install ----------------------------------------------------------------

resolve_version() {
  # Print the exact version to install. "latest" is resolved once and pinned.
  if [[ -n "$TARBALL_URL" ]]; then
    if [[ "$REQUESTED_VERSION" == "latest" ]]; then
      printf 'tarball\n'
    else
      printf '%s\n' "$REQUESTED_VERSION"
    fi
    return 0
  fi
  if [[ "$REQUESTED_VERSION" != "latest" ]]; then
    [[ "$REQUESTED_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]] \
      || die "invalid --version '$REQUESTED_VERSION'. Use x.y.z or 'latest'." 2
    printf '%s\n' "$REQUESTED_VERSION"
    return 0
  fi
  need_cmd npm
  local v=""; v="$(npm view "$PACKAGE" version 2>/dev/null | tail -n1 | tr -d ' \r\n')" || true
  [[ -n "$v" ]] || die "cannot resolve '$PACKAGE@latest' from the registry. Check network/registry or pin --version x.y.z."
  printf '%s\n' "$v"
}

fetch_tarball() {
  # $1 = destination file. Prints nothing; verifies sha256 when provided.
  local dest="$1"
  if [[ "$TARBALL_URL" =~ ^https?:// ]]; then
    need_cmd curl
    curl -fsSL --proto '=https' --tlsv1.2 -o "$dest" "$TARBALL_URL" \
      || die "download failed: $TARBALL_URL"
  else
    [[ -r "$TARBALL_URL" ]] || die "tarball not readable: $TARBALL_URL"
    cp "$TARBALL_URL" "$dest"
  fi
  if [[ -n "$TARBALL_SHA256" ]]; then
    need_cmd sha256sum
    local actual=""; actual="$(sha256sum "$dest" | awk '{print $1}')"
    [[ "$actual" == "$TARBALL_SHA256" ]] \
      || die "checksum mismatch for tarball. Expected $TARBALL_SHA256, got $actual. Refusing."
    log "tarball checksum ok (sha256:$actual)."
  fi
}

npm_global_root() {
  npm root -g 2>/dev/null || printf '%s/lib/node_modules' "$PREFIX"
}

do_install() {
  gate_platform
  local user=""; user="$(target_user)"
  local home=""; home="$(target_home "$user")"
  local state_dir="$home/.dbpilot"
  local state existed_before="missing"
  if [[ -e "$state_dir" ]]; then existed_before="present"; fi

  if [[ "$(id -u)" -ne 0 && "$PREFIX" == "/usr"* ]]; then
    die "system prefix $PREFIX needs root. Re-run with sudo, or pass --prefix \"\$HOME/.local\" for a user install."
  fi

  local version=""; version="$(resolve_version)"
  log "plan: install ${PACKAGE}@${version} ${TARBALL_URL:+from tarball }to prefix $PREFIX (target user: $user)"

  if [[ "$DRY_RUN" == "1" ]]; then
    if [[ -n "$TARBALL_URL" ]]; then
      log "dry-run: would fetch $TARBALL_URL, verify sha256, npm install -g tarball, then verify."
    else
      log "dry-run: would run: npm install -g --no-audit --no-fund ${PACKAGE}@${version}"
    fi
    log "dry-run: would then verify: dbpilot --version, isolated init+doctor in a temp DBPILOT_HOME."
    return 0
  fi

  ensure_node
  need_cmd npm; need_cmd mktemp; need_cmd sha256sum

  if [[ -n "$TARBALL_URL" ]]; then
    local tmp=""; tmp="$(mktemp -d)"
    cleanup_tmp() { rm -rf "$tmp"; }
    trap cleanup_tmp RETURN
    local tgz="$tmp/dbpilot.tgz"
    fetch_tarball "$tgz"
    log "installing tarball..."
    npm install -g --no-audit --no-fund --prefix "$PREFIX" "$tgz"
    trap - RETURN
    rm -rf "$tmp"
  else
    log "installing ${PACKAGE}@${version}..."
    npm install -g --no-audit --no-fund --prefix "$PREFIX" "${PACKAGE}@${version}"
  fi

  verify_install "$user" "$home" "$state_dir" "$existed_before" "${version}"
  log "installed. Next (as $user, NOT as root unless root is the runtime identity):"
  log "  dbpilot init && dbpilot doctor"
}

verify_install() {
  # $1 user, $2 home, $3 state_dir, $4 existed_before, $5 version
  local user="$1" home="$2" state_dir="$3" existed_before="$4" version="$5"
  case ":$PATH:" in
    *":$PREFIX/bin:"*) ;;
    *) export PATH="$PREFIX/bin:$PATH" ;;
  esac
  command -v dbpilot >/dev/null 2>&1 || die "verification failed: 'dbpilot' not on PATH after install (prefix $PREFIX/bin)."

  if [[ "$version" != "tarball" ]]; then
    local got=""; got="$(dbpilot --version 2>/dev/null | tr -d ' \r\n')"
    [[ "$got" == "$version" ]] || die "verification failed: dbpilot --version reports '$got', expected '$version'."
    log "dbpilot --version $got"
  else
    log "dbpilot --version $(dbpilot --version 2>/dev/null || echo unknown) (tarball build)"
  fi
  dbpilot --help >/dev/null 2>&1 || die "verification failed: 'dbpilot --help' exited non-zero."

  # Isolated functional check: temp home only, then delete it.
  local check_tmp=""; check_tmp="$(mktemp -d)"
  cleanup_check() { rm -rf "$check_tmp"; }
  trap cleanup_check RETURN
  as_target "$user" env DBPILOT_HOME="$check_tmp/state" dbpilot init --output json >/dev/null \
    || die "verification failed: 'dbpilot init' in isolated temp home failed."
  as_target "$user" env DBPILOT_HOME="$check_tmp/state" dbpilot doctor --output json >/dev/null \
    || die "verification failed: 'dbpilot doctor' in isolated temp home failed."
  trap - RETURN
  rm -rf "$check_tmp"
  log "isolated init+doctor check passed (temp dir, cleaned up)."

  # Install-time state pollution guard: ~/.dbpilot must be untouched.
  if [[ "$existed_before" == "missing" && -e "$state_dir" ]]; then
    die "installer created $state_dir. Installers must never write operator state. Remove it and report this bug."
  fi
  log "state untouched: $state_dir ($existed_before → $([[ -e "$state_dir" ]] && echo present || echo missing))."
}

# --- check / uninstall --------------------------------------------------------

do_check() {
  # Read-only where possible: no network, no writes outside a temp dir.
  if ! command -v dbpilot >/dev/null 2>&1; then
    die "check failed: 'dbpilot' not found on PATH." 1
  fi
  log "dbpilot: $(command -v dbpilot) ($(dbpilot --version 2>/dev/null || echo version-unknown))"
  local user=""; user="$(target_user)"
  local check_tmp=""; check_tmp="$(mktemp -d)"
  cleanup_do_check() { rm -rf "$check_tmp"; }
  trap cleanup_do_check RETURN
  as_target "$user" env DBPILOT_HOME="$check_tmp/state" dbpilot init --output json >/dev/null \
    || die "check failed: isolated 'dbpilot init' failed." 1
  as_target "$user" env DBPILOT_HOME="$check_tmp/state" dbpilot doctor --output json >/dev/null \
    || die "check failed: isolated 'dbpilot doctor' failed (exit $?)." 8
  trap - RETURN
  rm -rf "$check_tmp"
  log "check passed: binary works, isolated init+doctor healthy."
}

do_uninstall() {
  gate_platform
  if [[ "$DRY_RUN" == "1" ]]; then
    log "dry-run: would run: npm uninstall -g --prefix $PREFIX $PACKAGE (state left alone)."
    return 0
  fi
  need_cmd npm
  if npm ls -g --prefix "$PREFIX" "$PACKAGE" >/dev/null 2>&1; then
    log "removing ${PACKAGE} from prefix $PREFIX..."
    npm uninstall -g --prefix "$PREFIX" "$PACKAGE"
  else
    warn "'$PACKAGE' not registered under prefix $PREFIX; removing stray binary if present."
    rm -f "$PREFIX/bin/dbpilot"
  fi
  if command -v dbpilot >/dev/null 2>&1; then
    warn "'dbpilot' still on PATH at $(command -v dbpilot). Another prefix may provide it."
  else
    log "uninstalled. Operator state was left alone (remove ~/​.dbpilot manually if desired: rm -rf ~/.dbpilot)."
  fi
}

main() {
  parse_args "$@"
  case "$ACTION" in
    install)   do_install ;;
    check)     do_check ;;
    uninstall) do_uninstall ;;
  esac
}

main "$@"
