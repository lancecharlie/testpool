#!/bin/sh
# Run ONCE on a fresh rented machine, as root (or: sudo sh setup.sh).
# Makes the test machine for tools/remote_suite.py (an internal ruling):
#   - a user `suite` with NO sudo and no password (ssh key login only: append the public key of the Mac to /home/suite/.ssh/authorized_keys)
#   - python3 (same major.minor as the Mac: `python3 -c 'import sys;print("%d.%d"%sys.version_info[:2])'` there; this script prints what it got),
#     rsync, git, openssh-server
#   - /home/suite/suite, where the jobs land
# It installs no secret, opens no VPN, runs no other service. This machine carries test jobs only, never personal traffic.
set -eu
[ "$(id -u)" = 0 ] || { echo "run as root (or: sudo sh setup.sh)" >&2; exit 1; }
if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && apt-get install -y -qq python3 rsync git openssh-server curl xz-utils libatomic1 util-linux
elif command -v dnf >/dev/null 2>&1; then
    dnf install -y -q python3 rsync git openssh-server curl xz libatomic util-linux-core
else
    echo "no apt-get or dnf: install python3, rsync, git by hand" >&2
    exit 1
fi
id suite >/dev/null 2>&1 || useradd --create-home --shell /bin/bash suite
passwd -l suite >/dev/null 2>&1 || true
gpasswd -d suite sudo >/dev/null 2>&1 || true
install -d -m 700 -o suite -g suite /home/suite/.ssh
touch /home/suite/.ssh/authorized_keys
chown suite:suite /home/suite/.ssh/authorized_keys
chmod 600 /home/suite/.ssh/authorized_keys
install -d -o suite -g suite /home/suite/suite
# called from user-data by tools/remote_instance.py (an internal ruling): SUITE_PUBKEY is the Mac's public key, SUITE_PYTHON a version
# that uv installs system-wide as /usr/local/bin/python<version> (the Ubuntu 24.04 image has 3.12; the Mac runs 3.14)
if [ -n "${SUITE_PUBKEY:-}" ]; then
    grep -qxF "$SUITE_PUBKEY" /home/suite/.ssh/authorized_keys || echo "$SUITE_PUBKEY" >> /home/suite/.ssh/authorized_keys
fi
if [ -n "${SUITE_PYTHON:-}" ]; then
    command -v curl >/dev/null 2>&1 || apt-get install -y -qq curl
    curl -LsSf https://astral.sh/uv/install.sh | env UV_INSTALL_DIR=/usr/local/bin UV_NO_MODIFY_PATH=1 sh
    export UV_PYTHON_INSTALL_DIR=/opt/uv-python
    /usr/local/bin/uv python install "$SUITE_PYTHON"
    ln -sf "$(/usr/local/bin/uv python find "$SUITE_PYTHON")" "/usr/local/bin/python$SUITE_PYTHON"
fi
# SUITE_NODE: a Node major (the Mac runs v26; landing.remote.node_version, exported into user-data by src/remote/instance.ts, ruling
# an internal ruling). The newest release of that major from nodejs.org/dist is unpacked over /usr/local, so node and npm
# land in /usr/local/bin where the suite runner finds them. Unset: no node, nothing printed. The .test.ts steps of the TS suite ran
# under python3.14 on 2026-11-01 because the image had no node (65 steps rc 2, "Unknown option: --test").
if [ -n "${SUITE_NODE:-}" ]; then
    case "$(uname -m)" in x86_64) narch=x64 ;; aarch64) narch=arm64 ;; *) echo "node: unsupported arch $(uname -m)" >&2; exit 1 ;; esac
    nver=$(curl -fsSL https://nodejs.org/dist/index.json | python3 -c 'import json,sys; m="v"+sys.argv[1]+"."; print(next(e["version"] for e in json.load(sys.stdin) if e["version"].startswith(m)))' "$SUITE_NODE")
    curl -fsSL "https://nodejs.org/dist/$nver/node-$nver-linux-$narch.tar.xz" | tar -xJ -C /usr/local --strip-components=1 --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE'
    echo "node:    $(/usr/local/bin/node -v) at /usr/local/bin/node"
fi
echo "python3: $(python3 --version)"
echo "rsync:   $(rsync --version | head -1)"
echo "git:     $(git --version)"
touch /home/suite/.ready && chown suite:suite /home/suite/.ready          # remote_instance.py waits for this file: the key is in place before uv finishes
echo "done. Next: append the Mac's ~/.ssh/id_ed25519.pub to /home/suite/.ssh/authorized_keys, then on the Mac fill landing.remote and call the testpool_remote_doctor tool"
