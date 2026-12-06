#!/bin/bash
# ----------------------------------------------------------------------------------------------------------------------
# Docling add-on — document reader (PDF/Word) with Docling on THIS server: heading, table extraction, OCR, Markdown output, OCR of scans: Tesseract (Lithuanian, Russian, English) — the orchestrator reads the engine and languages from state.json (ocr)
# Runs on loopback 127.0.0.1:5001. Documents never leave this machine.
#
#   sudo aigentron addon enable docling                                              (= bare.sh install)
#
#   bare.sh install   [--dry-run] [--files-only]   packages (python3), docling-serve, venv, unit, state.json
#   bare.sh uninstall [--purge] [--dry-run]        stop + remove unit; --purge also removes /opt/aigentron/docling, the home and the user
#   bare.sh status                                 what is installed / running (no root needed)
#
#   ENV: DATA_DIR (state.json location, default /opt/aigentron/data), PREFIX (default /opt/aigentron/docling),
#         SVC_USER=aigentron-docling, SVC_HOME=/var/lib/aigentron-docling, UNIT=aigentron-docling.service, PORT=5001
#
# Supported: Debian 11+, Ubuntu 22.04+, Amazon Linux 2023 / Fedora (dnf); x86_64 or aarch64.
# ----------------------------------------------------------------------------------------------------------------------
set -eu

ADDON_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ADDON_NAME=docling
PREFIX="${PREFIX:-/opt/aigentron/docling}"
SVC_USER=aigentron-docling
SVC_HOME=/var/lib/aigentron-docling
DATA_DIR="${DATA_DIR:-/opt/aigentron/data}"
STATE_DIR="$DATA_DIR/addons/$ADDON_NAME"
UNIT=aigentron-docling.service
PORT=5001

CMD="${1:-install}"; [ $# -gt 0 ] && shift
DRY_RUN=0; PURGE=0; FILES_ONLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --purge) PURGE=1 ;;
    --files-only) FILES_ONLY=1 ;;   # everything but the unit and the start
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "bare.sh: unknown option $1" >&2; exit 2 ;;
  esac
  shift
done
case "$CMD" in install|uninstall|status) ;; *) echo "usage: bare.sh install|uninstall|status [--dry-run] [--purge] [--files-only]" >&2; exit 2 ;; esac

log()  { printf '[docling] %s\n' "$1"; }
warn() { printf '[docling] WARNING: %s\n' "$1" >&2; }
die()  { printf '[docling] ERROR: %s\n' "$1" >&2; exit 1; }
run()  { if [ "$DRY_RUN" = 1 ]; then printf '[docling]   would run: %s\n' "$*"; else "$@"; fi; }

# ---- system facts ----------------------------------------------------------------------------------------------------
ARCH=$(uname -m)
OS_ID=unknown; OS_VERSION=; OS_PRETTY="$(uname -s)"
if [ -r /etc/os-release ]; then
  . /etc/os-release
  OS_ID="${ID:-unknown}"; OS_VERSION="${VERSION_ID:-}"; OS_PRETTY="${PRETTY_NAME:-$OS_ID $OS_VERSION}"
fi
PKG=
case "$OS_ID" in debian|ubuntu) PKG=apt ;; amzn|fedora) PKG=dnf ;; esac
NEWER_OS=0
version_at_least() { [ -n "$1" ] && [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }
supported() {
  case "$OS_ID:$OS_VERSION" in
    debian:11|debian:12|debian:13|ubuntu:22.04|ubuntu:24.04|amzn:2023|fedora:*) return 0 ;;
    debian:*) version_at_least "$OS_VERSION" 11 && { NEWER_OS=1; return 0; } ;;
    ubuntu:*) version_at_least "$OS_VERSION" 22.04 && { NEWER_OS=1; return 0; } ;;
  esac
  return 1
}
HAS_SYSTEMD=0; [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && HAS_SYSTEMD=1

pkg_installed() {
  case "$PKG" in
    apt) dpkg-query -W -f '${Status}' "$1" 2>/dev/null | grep -q 'install ok installed' ;;
    dnf) rpm -q "$1" >/dev/null 2>&1 ;;
  esac
}

pkg_available() {
  case "$PKG" in
    apt) apt-cache policy "$1" 2>/dev/null | grep 'Candidate: [0-9]' >/dev/null ;;
    dnf) dnf -q list --available "$1" >/dev/null 2>&1 || rpm -q "$1" >/dev/null 2>&1 ;;
  esac
}

APT_UPDATED=0
pkg_install() {  # only the missing ones are installed (idempotent, fast on a re-run)
  missing=""
  for p in "$@"; do pkg_installed "$p" || missing="$missing $p"; done
  [ -n "$missing" ] || return 0
  log "installing:$missing"
  if [ "$PKG" = apt ] && [ "$APT_UPDATED" = 0 ]; then run env DEBIAN_FRONTEND=noninteractive apt-get update -qq </dev/null; APT_UPDATED=1; fi
  case "$PKG" in
    apt) run env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $missing </dev/null ;;
    dnf) run dnf install -y -q --setopt=install_weak_deps=False $missing </dev/null ;;
  esac
}

ram_mb() { sed -n 's/.*"ramMb": *\([0-9][0-9]*\).*/\1/p' "$ADDON_DIR/addon.json" | head -1; }
addon_version() { sed -n 's/.*"version": *"\([^\"]*\)".*/\1/p' "$ADDON_DIR/addon.json" | head -1; }

preflight() {
  if [ "$(id -u)" != 0 ]; then [ "$DRY_RUN" = 1 ] && warn "not root — the real install needs: sudo aigentron addon enable docling" || die "this needs root — run: sudo aigentron addon enable docling"; fi
  [ -n "$PKG" ] && supported || die "this add-on supports Debian 11 or newer, Ubuntu 22.04 or newer, Amazon Linux 2023 and Fedora — this is '$OS_PRETTY'."
  [ "$NEWER_OS" = 1 ] && warn "$OS_PRETTY is newer than the systems this add-on was tried on (Debian 13, Ubuntu 24.04) — going ahead; the self-test at the end shows whether it works."
  case "$ARCH" in x86_64|aarch64) ;; *) die "unsupported CPU architecture '$ARCH' (x86_64 and aarch64 only)" ;; esac
  command -v python3 >/dev/null 2>&1 && ! python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' && die "docling-serve needs Python 3.10 or newer — this system has $(python3 -V 2>&1)."
  if [ "$HAS_SYSTEMD" = 0 ] && [ "$FILES_ONLY" = 0 ]; then
    [ "$DRY_RUN" = 1 ] && warn "no systemd here — a real install needs it" || die "systemd is required to run the docling server as a service (no /run/systemd/system)."
  fi
  need_mb=5000; [ "$FILES_ONLY" = 1 ] && need_mb=0
  for d in /opt /var/lib; do
    free_mb=$(df -Pm "$d" 2>/dev/null | awk 'NR==2{print $4}')
    [ -n "$free_mb" ] && [ "$free_mb" -lt "$need_mb" ] && die "only ${free_mb} MB free on $d — this add-on needs about ${need_mb} MB (models, venv, packages)"
  done
  mem_mb=$(awk '/MemTotal/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)
  if [ "$mem_mb" -gt 0 ] && [ "$mem_mb" -lt 2048 ]; then
    warn "this machine has ${mem_mb} MB RAM: docling-serve and dependencies may need more. Consider a swap file (docs/small-servers.md)"
  fi
  log "system: $OS_PRETTY ($ARCH), packages: $PKG, systemd: $( [ "$HAS_SYSTEMD" = 1 ] && echo yes || echo no)"
}

# ---- packages, user --------------------------------------------------------------------------------------------------
install_packages() {
  case "$PKG" in
    apt)
      pkg_install ca-certificates curl python3 python3-venv python3-pip libgl1 libglib2.0-0 tesseract-ocr tesseract-ocr-lit tesseract-ocr-rus tesseract-ocr-eng tesseract-ocr-osd
      ;;
    dnf)
      pkg_install ca-certificates python3 python3-pip mesa-libGL glib2 tesseract
      # language data: only the packages this system has (a missing name must not stop the install)
      for lp in tesseract-langpack-lit tesseract-langpack-rus tesseract-langpack-eng tesseract-osd; do
        if pkg_available "$lp"; then pkg_install "$lp"; else warn "package $lp is not available here — OCR of that language may not work"; fi
      done
      ;;
  esac
  command -v python3 >/dev/null 2>&1 || [ "$DRY_RUN" = 1 ] || die "python3 is missing"
}
create_user() {
  if ! getent passwd "$SVC_USER" >/dev/null; then
    log "creating the system user $SVC_USER (home $SVC_HOME)"
    nologin=/usr/sbin/nologin; [ -x "$nologin" ] || nologin=/sbin/nologin
    run useradd -r -U -d "$SVC_HOME" -s "$nologin" -M "$SVC_USER"
  fi
  run mkdir -p "$SVC_HOME"
  run chown -R "$SVC_USER:$SVC_USER" "$SVC_HOME"
  run chmod 700 "$SVC_HOME"
}

# ---- downloads -------------------------------------------------------------------------------------------------------
sha_of() { sha256sum "$1" | awk '{print $1}'; }
fetch() {  # fetch URL DEST SHA256 — skipped when DEST already has that hash; a wrong hash stops the install
  url="$1"; dest="$2"; want="$3"
  if [ -f "$dest" ] && [ "$(sha_of "$dest")" = "$want" ]; then return 0; fi
  log "downloading $(basename "$dest")"
  curl -fsSL --retry 3 --max-time 900 -o "$dest.part" "$url" || { rm -f "$dest.part"; die "could not download $url"; }
  got=$(sha_of "$dest.part")
  [ "$got" = "$want" ] || { rm -f "$dest.part"; die "$(basename "$dest"): the download does not match the pinned sha256 (got $got) — refusing to use it"; }
  mv "$dest.part" "$dest"
}

DOCLING_SERVE_VERSION=1.41.0
install_docling() {
  if [ "$DRY_RUN" = 1 ]; then log "would create a venv in $PREFIX/venv, pip install docling-serve==$DOCLING_SERVE_VERSION (CPU-only torch wheels), download the models into $PREFIX/models"; return 0; fi
  mkdir -p "$PREFIX/models"
  if [ ! -x "$PREFIX/venv/bin/python" ]; then python3 -m venv "$PREFIX/venv" || die "python3 -m venv failed (is python3-venv installed?)"; fi
  if [ "$(cat "$PREFIX/.ds" 2>/dev/null)" != "$DOCLING_SERVE_VERSION" ]; then
    log "pip install docling-serve==$DOCLING_SERVE_VERSION (CPU-only torch, a few GB of wheels)"
    "$PREFIX/venv/bin/pip" install -q --disable-pip-version-check --no-cache-dir --extra-index-url https://download.pytorch.org/whl/cpu "docling-serve==$DOCLING_SERVE_VERSION" </dev/null \
      || die "pip could not install docling-serve (network? disk? Python older than 3.10?)"
    echo "$DOCLING_SERVE_VERSION" > "$PREFIX/.ds"
    rm -f "$PREFIX/.models"   # a new version may need other models
    FILES_CHANGED=1
  fi
  if [ ! -f "$PREFIX/.models" ]; then
    log "downloading the Docling models into $PREFIX/models (the layout, table and OCR models; a few hundred MB)"
    HF_HOME="$PREFIX/models" "$PREFIX/venv/bin/docling-tools" models download </dev/null || die "the Docling models could not be downloaded (network? disk?)"
    echo 1 > "$PREFIX/.models"
    FILES_CHANGED=1
  fi
  chown -R "$SVC_USER:$SVC_USER" "$PREFIX/models"   # the service user may add model files there
  chmod -R o+rX "$PREFIX"
}

# ---- systemd --------------------------------------------------------------------------------------------------------
unit_text() {
  cat <<UNITEOF
# generated by infra/addons/docling/bare.sh — do not edit (re-run the add-on install to regenerate)
[Unit]
Description=Aigentron local docling (document reader, Markdown output, OCR)
After=network.target

[Service]
Type=simple
User=$SVC_USER
Group=$SVC_USER
Environment=HOME=$SVC_HOME
Environment=HF_HOME=$PREFIX/models
Environment=HF_HUB_OFFLINE=1
Environment=DOCLING_SERVE_ENABLE_UI=false
Environment=DOCLING_SERVE_ENG_LOC_NUM_WORKERS=1
Environment=DOCLING_SERVE_MAX_SYNC_WAIT=600
Environment=PYTHONUNBUFFERED=1
WorkingDirectory=$SVC_HOME
ExecStart=$PREFIX/venv/bin/docling-serve run --host 127.0.0.1 --port $PORT
Restart=always
RestartSec=3
OOMScoreAdjust=300
MemoryMax=$(ram_mb)M
TasksMax=512
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=$SVC_HOME $PREFIX/models
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictRealtime=yes
LockPersonality=yes
UMask=0077

[Install]
WantedBy=multi-user.target
UNITEOF
}

write_unit() {
  if [ "$DRY_RUN" = 1 ]; then log "would write /etc/systemd/system/$UNIT and enable --now it"; return 0; fi
  tmp=$(mktemp)
  unit_text > "$tmp"
  changed=0
  if ! cmp -s "$tmp" "/etc/systemd/system/$UNIT" 2>/dev/null; then install -m 644 "$tmp" "/etc/systemd/system/$UNIT"; changed=1; fi
  rm -f "$tmp"
  systemctl daemon-reload
  if [ "$changed" = 1 ] || [ "${FILES_CHANGED:-0}" = 1 ]; then log "systemd unit or files updated — (re)starting $UNIT"; systemctl enable "$UNIT" >/dev/null 2>&1; systemctl restart "$UNIT"
  elif ! systemctl is-active --quiet "$UNIT"; then systemctl enable --now "$UNIT" >/dev/null 2>&1 || systemctl start "$UNIT"
  else log "systemd unit unchanged — $UNIT already running"
  fi
}

# ---- verification + state --------------------------------------------------------------------------------------------
http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 3 "$1" 2>/dev/null || true; }
wait_up() { i=0; while [ "$i" -lt "$1" ]; do [ "$(http_code "http://127.0.0.1:$PORT/health")" = 200 ] && return 0; sleep 1; i=$((i + 1)); done; return 1; }
selftest() {
  [ "$DRY_RUN" = 1 ] && return 0
  dir=$(mktemp -d)
  printf '# Hello\n\nThis is a test.\n' > "$dir/test.md"
  code=$(curl -s -o "$dir/out.json" -w '%{http_code}' --max-time 120 -F "files=@$dir/test.md" -F "to_formats=md" -F "from_formats=md" "http://127.0.0.1:$PORT/v1/convert/file" 2>/dev/null || true)
  ok=0; [ "$code" = 200 ] && grep -q md_content "$dir/out.json" && ok=1
  rm -rf "$dir"
  if [ "$ok" = 1 ]; then log "conversion works"; return 0; fi
  warn "the conversion test failed (HTTP $code) — journalctl -u $UNIT -n 50"; return 1
}
write_state() {  # $1 = true|false, $2.. = notes
  enabled="$1"; shift
  [ "$DRY_RUN" = 1 ] && { log "would write $STATE_DIR/state.json (enabled: $enabled)"; return 0; }
  mkdir -p "$STATE_DIR"; chmod 755 "$STATE_DIR"
  notes=""; for n in "$@"; do notes="$notes${notes:+, }\"$(printf '%s' "$n" | sed 's/"/\\\"/g')\""; done
  ep='"api": "http://127.0.0.1:'"$PORT"'"'
  [ "$enabled" = true ] || ep=''
  cat > "$STATE_DIR/state.json.tmp" <<STATEEOF
{
  "name": "$ADDON_NAME",
  "enabled": $enabled,
  "backend": "bare",
  "version": "$(addon_version)",
  "installedAt": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "arch": "$ARCH",
  "os": "$OS_ID $OS_VERSION",
  "endpoints": { $ep },
  "ocr": { "engine": "tesseract", "langs": ["lit", "rus", "eng"] },
  "profiles": [],
  "units": ["$UNIT"],
  "notes": [$notes]
}
STATEEOF
  mv "$STATE_DIR/state.json.tmp" "$STATE_DIR/state.json"
  chmod 644 "$STATE_DIR/state.json"
  log "state: $STATE_DIR/state.json"
}

# ---- commands --------------------------------------------------------------------------------------------------------
# Does Tesseract have the languages the scans need? A warning only: the add-on works, those scans are just not read.
check_tesseract() {
  [ "$DRY_RUN" = 1 ] || [ "$FILES_ONLY" = 1 ] && return 0
  command -v tesseract >/dev/null 2>&1 || { warn "tesseract is not installed — scans will not be read"; return 0; }
  have=$(tesseract --list-langs 2>/dev/null || true); missing=""
  for l in lit rus eng osd; do printf '%s\n' "$have" | grep -qx "$l" || missing="$missing $l"; done
  [ -z "$missing" ] || warn "tesseract language data missing:$missing — scans in those languages will not be read"
}

do_install() {
  preflight
  [ "$DRY_RUN" = 1 ] && log "DRY RUN — nothing is changed; this is the plan:"
  install_packages
  create_user
  install_docling
  check_tesseract
  if [ "$FILES_ONLY" = 1 ]; then log "files only: everything is in $PREFIX; no unit was written and nothing was started"; return 0; fi
  write_unit
  if [ "$DRY_RUN" = 1 ]; then write_state true; return 0; fi
  ok=1
  if wait_up 120; then log "the docling server answers on http://127.0.0.1:$PORT"; else warn "the docling server does not answer on :$PORT — journalctl -u $UNIT -n 50"; ok=0; fi
  [ "$ok" = 1 ] && { selftest || ok=0; }
  if [ "$ok" = 1 ]; then
    write_state true "docling-serve 1.41.0; models predownloaded"
    log "done. Settings → Knowledge: set the Docling address to http://127.0.0.1:$PORT"
  else
    write_state false "installed, but a check failed — see aigentron addon logs docling"
    die "installed, but something did not come up — aigentron addon logs docling"
  fi
}

do_uninstall() {
  [ "$(id -u)" = 0 ] || [ "$DRY_RUN" = 1 ] || die "this needs root — run: sudo aigentron addon disable docling"
  log "stopping and removing $UNIT$([ "$PURGE" = 1 ] && echo ', the home, the user and '$PREFIX' (--purge)')"
  if [ "$HAS_SYSTEMD" = 1 ]; then
    run systemctl disable --now "$UNIT" 2>/dev/null || true
    run rm -f "/etc/systemd/system/$UNIT"
    run systemctl daemon-reload
    run systemctl reset-failed 2>/dev/null || true
  fi
  if [ "$PURGE" = 1 ]; then
    run rm -rf "$PREFIX" "$SVC_HOME"
    getent passwd "$SVC_USER" >/dev/null && run userdel "$SVC_USER" 2>/dev/null || true
    getent group "$SVC_USER" >/dev/null && run groupdel "$SVC_USER" 2>/dev/null || true
    write_state false "purged: $PREFIX (venv, models)"
    log "purged."
  else
    write_state false "disabled: the unit is removed; $PREFIX (venv, models) is kept"
    log "disabled. The venv and models are kept: enable again to restart, or disable --purge to remove everything."
  fi
}

do_status() {
  echo "add-on: docling ($OS_PRETTY, $ARCH)"
  if [ -f "$STATE_DIR/state.json" ]; then cat "$STATE_DIR/state.json"; else echo "state: not installed (no $STATE_DIR/state.json)"; fi
  [ "$HAS_SYSTEMD" = 1 ] && [ -f "/etc/systemd/system/$UNIT" ] && printf '  %-30s %s\n' "$UNIT" "$(systemctl is-active "$UNIT" 2>/dev/null || true)"
  printf '  API http://127.0.0.1:%s/health   HTTP %s\n' "$PORT" "$(http_code "http://127.0.0.1:$PORT/health")"
}

case "$CMD" in
  install) do_install ;;
  uninstall) do_uninstall ;;
  status) do_status ;;
esac
