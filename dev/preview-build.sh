#!/bin/bash
# Builds the standalone visual preview of the panel into dev/out/.
# Requires a dsh checkout for esbuild, React, react-dom and the theme stylesheet.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DEV="$ROOT/dev"
OUT="$DEV/out"

CHECKOUT="${DSH_CHECKOUT:-}"
if [ -z "$CHECKOUT" ]; then
  for candidate in /media/ict/19BD52556106DE5A/deepseek-harness "$HOME/dsh-harness" "$HOME/dsh"; do
    if [ -d "$candidate/packages" ]; then CHECKOUT="$candidate"; break; fi
  done
fi
if [ -z "$CHECKOUT" ] || [ ! -d "$CHECKOUT/packages" ]; then
  echo "preview: cannot locate the dsh checkout (set DSH_CHECKOUT)" >&2
  exit 1
fi

ESBUILD="$CHECKOUT/node_modules/.bin/esbuild"
if [ ! -x "$ESBUILD" ]; then
  echo "preview: esbuild not found at $ESBUILD" >&2
  exit 1
fi

rm -rf "$OUT"
mkdir -p "$OUT"

# The client half is hand-authored and ships as-is; the preview mounts that exact file.
node -e '
  const fs = require("fs");
  const src = fs.readFileSync(process.argv[1], "utf8");
  fs.writeFileSync(process.argv[2], "export function boot() {\n" + src + "\n}\n");
' "$ROOT/src/client.js" "$OUT/client-module.js"

# Stylesheet + fonts straight from the shipped theme package, so token values are the real ones.
cp -r "$CHECKOUT/packages/client/ui-theme/src/styles" "$OUT/styles"

# Dependency resolution for the bundler (no install step, no lockfile churn).
mkdir -p "$DEV/.preview-modules"
node -e '
  const fs = require("fs");
  const path = require("path");
  const checkout = process.argv[1];
  const store = path.join(checkout, "node_modules/.pnpm");
  const pick = (pattern) => {
    const hit = fs.readdirSync(store).filter((name) => name.startsWith(pattern)).sort()[0];
    if (hit === undefined) throw new Error("missing dependency: " + pattern);
    return path.join(store, hit, "node_modules", pattern.replace(/@[^@]*$/, "").replace(/_$/, "") || "");
  };
  const link = (name, target) => {
    const dest = path.join(process.argv[2], name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.symlinkSync(target, dest, "dir");
  };
  // Version-agnostic: the checkout store holds whichever React the repo ships.
  link("react", pick("react@"));
  link("react-dom", pick("react-dom@"));
' "$CHECKOUT" "$DEV/.preview-modules"

ln -sfn "$DEV/.preview-modules" "$OUT/node_modules"

HASH="$(date +%s)"
"$ESBUILD" "$OUT/preview-entry.js" --bundle --format=esm --outfile="$OUT/bundle.js" --log-level=warning 2>/dev/null || {
  cp "$DEV/preview-entry.js" "$OUT/preview-entry.js"
  "$ESBUILD" "$OUT/preview-entry.js" --bundle --format=esm --outfile="$OUT/bundle.js" --log-level=warning
}

cat > "$OUT/index.html" <<HTML
<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>session-subagent-models · preview</title>
<link rel="stylesheet" href="./styles/base.css">
<link rel="stylesheet" href="./styles/design-platform.css">
<link rel="stylesheet" href="./styles/gradient-shadow-text.css">
<link rel="stylesheet" href="./styles/corner-shape.css">
<link rel="stylesheet" href="./styles/focus.css">
<link rel="stylesheet" href="./styles/scrollbar.css">
<style>
  html, body { margin: 0; height: 100%; }
  body { font-family: var(--dsw-font-family, system-ui); }
  #root { height: 100%; }
</style>
</head>
<body>
<div id="root"></div>
<script type="module" src="./bundle.js?h=$HASH"></script>
</body>
</html>
HTML

echo "preview: $OUT/index.html"
