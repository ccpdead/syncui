#!/usr/bin/env bash
# Build the SyncUI VS Code extension (.vsix) for Linux x86_64.
set -euo pipefail
cd "$(dirname "$0")/.."
ext=extension

# Remote agents (both architectures) and the local askpass bridge.
./scripts/build-tools.sh

host_arch="$(uname -m)"
RUSTFLAGS='-C linker=rust-lld' cargo build --locked --release \
  --manifest-path crates/sync-app/Cargo.toml --bin syncui-daemon \
  --target "$host_arch-unknown-linux-musl"

rm -rf "$ext/bin" "$ext/resources"
mkdir -p "$ext/bin" "$ext/resources/agents/x86_64" "$ext/resources/agents/aarch64"
install -m 755 "crates/sync-app/target/$host_arch-unknown-linux-musl/release/syncui-daemon" "$ext/bin/syncui-daemon"
install -m 644 src-tauri/resources/syncui-bridge.gz "$ext/resources/syncui-bridge.gz"
for arch in x86_64 aarch64; do
  install -m 644 "src-tauri/resources/agents/$arch/syncui-agent.gz" "$ext/resources/agents/$arch/syncui-agent.gz"
done

npm run build:webview
(cd "$ext" && npm ci --no-audit --no-fund && npm test && npm run typecheck && npm run build && npx vsce package --no-dependencies --allow-missing-repository)
ls -lh "$ext"/*.vsix
