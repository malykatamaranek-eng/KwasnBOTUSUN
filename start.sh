#!/bin/bash
set -e
cd "$(dirname "$0")"
echo "═══════════════════════════════════════"
echo "  KwasnySocialHouse Bot — Node.js"
echo "═══════════════════════════════════════"

# ──────────────────────────────────────
# Cleanup starych procesów VNC (per-profile)
# ──────────────────────────────────────
echo "[CLEANUP] Zamykam stare procesy VNC..."
pkill -f Xvfb 2>/dev/null || true
pkill -f x11vnc 2>/dev/null || true
pkill -f websockify 2>/dev/null || true
pkill -f fluxbox 2>/dev/null || true
sleep 1

echo "[VNC] Per-profile VNC — uruchamiane automatycznie przy starcie profilu"
echo ""

npm install
echo ""
echo "[START] Uruchamiam bota..."
node bot.js
