#!/usr/bin/env bash
# Claude Code on a LOCAL model (Ollama: gpt-oss:20b) through this stack's LiteLLM — the whole session, subagents included, runs on it.
# Your normal `claude` is not touched: the settings below live only in this process.
#
#   scripts/claude-local.sh [claude arguments]       e.g.  scripts/claude-local.sh -p "explain src/main.ts"
#
# Needs: the stack up (`docker compose up -d litellm`), Ollama running on the host (`ollama list` shows gpt-oss:20b),
# and the route `local-gptoss` in infra/litellm-config.yaml (restart litellm after editing it).
# Environment: LOCAL_CLAUDE_MODEL (default local-gptoss), LITELLM_URL (default http://127.0.0.1:4000), LITELLM_MASTER_KEY (read from .env when unset).
set -eu
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
url="${LITELLM_URL:-http://127.0.0.1:4000}"
model="${LOCAL_CLAUDE_MODEL:-local-gptoss}"
key="${LITELLM_MASTER_KEY:-}"
if [ -z "$key" ] && [ -f "$root/.env" ]; then key="$(sed -n 's/^LITELLM_MASTER_KEY=//p' "$root/.env" | tail -1)"; fi
key="${key:-sk-lds-master-dev}" # the compose default (docker-compose.yml) when .env does not set one
curl -fsS --max-time 3 "$url/health/liveliness" >/dev/null || { echo "claude-local: LiteLLM does not answer on $url — docker compose up -d litellm" >&2; exit 1; }
curl -fsS --max-time 3 http://127.0.0.1:11434/api/tags >/dev/null || echo "claude-local: warning — Ollama does not answer on :11434 (start the Ollama app)" >&2

unset ANTHROPIC_API_KEY
export ANTHROPIC_BASE_URL="$url"
export ANTHROPIC_AUTH_TOKEN="$key"
export ANTHROPIC_MODEL="$model"
export ANTHROPIC_DEFAULT_OPUS_MODEL="$model"
export ANTHROPIC_DEFAULT_SONNET_MODEL="$model"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="$model"
export ANTHROPIC_SMALL_FAST_MODEL="$model"
export CLAUDE_CODE_SUBAGENT_MODEL="$model"
export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
# no extended thinking: a model without it (qwen3-coder) makes Ollama reject the `thinking` parameter, and LiteLLM then retries until the session hangs
export MAX_THINKING_TOKENS=0
exec claude "$@"
