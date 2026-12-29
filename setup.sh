#!/usr/bin/env bash
# One-time deploy to your own Cloudflare account (free plan is enough).
# Run on your own computer from this folder:  ./setup.sh
set -euo pipefail
command -v node >/dev/null || { echo "Install Node.js 20+ first: https://nodejs.org"; exit 1; }
npm install
npx wrangler login                      # opens your browser to sign in to Cloudflare

# wrangler creates the database and key store on the first deploy; the server creates its tables on first use.
npx wrangler deploy | tee /tmp/shared-mcp-deploy.log

# Secrets: a passcode you type when an app connects, and a long random key for API agents.
API_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
echo
echo "Choose an owner passcode, at least 12 characters (you type it when ChatGPT, Claude or Grok connects):"
npx wrangler secret put OWNER_PASSCODE
printf '%s' "$API_KEY" | npx wrangler secret put OWNER_API_KEY
URL=$(grep -oE 'https://[a-z0-9.-]+\.workers\.dev' /tmp/shared-mcp-deploy.log | head -1)
echo
echo "Done. Your MCP server URL:  ${URL}/mcp"
echo "Your API key for API agents (save it in your password manager; it is not shown again):"
echo "  ${API_KEY}"
