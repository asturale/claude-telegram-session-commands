# Sourced by the claude-tg-* bash scripts, not run directly.
# Settings can be overridden in ~/.config/claude-tg.env, which is also where a
# long-lived token goes (see README.md in this directory).

# Directory of the real scripts, also when they are symlinked into ~/.local/bin.
CLAUDE_TG_BIN=$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")
export PATH="$CLAUDE_TG_BIN:$HOME/.local/bin:$HOME/.bun/bin:$PATH"

# Started from inside a Claude session (a Bash tool call), these would make the
# new session think it is a child session, which turns off transcript saving.
unset CLAUDE_CODE_CHILD_SESSION CLAUDECODE CLAUDE_CODE_SESSION_ID CLAUDE_PID \
      AI_AGENT CLAUDE_EFFORT CLAUDE_CODE_ENTRYPOINT CLAUDE_CODE_EXECPATH

# Background sessions inherit the environment of the daemon that `claude --bg`
# starts on demand, so every script that may start it loads the token.
if [ -f "$HOME/.config/claude-tg.env" ]; then set -a; . "$HOME/.config/claude-tg.env"; set +a; fi

: "${CLAUDE_TG_CWD:=$HOME}"                    # where sessions start
: "${CLAUDE_TG_MODEL:=opus}"                   # model for a fresh session
: "${CLAUDE_TG_PERMISSION_MODE:=auto}"         # permission mode for a fresh session
: "${CLAUDE_TG_BTW_MODEL:=$CLAUDE_TG_MODEL}"   # model for /btw side tasks
: "${CLAUDE_TG_REMEMBER_MODEL:=sonnet}"        # model for /remember

CHANNEL="plugin:telegram@claude-plugins-official"
TG_DIR="${TELEGRAM_STATE_DIR:-$HOME/.claude/channels/telegram}"
# The token and API root belong to a state dir and are read from its .env. Kept out of our
# environment, so a daemon that one of us starts can't hand them to another bot's sessions.
unset TELEGRAM_BOT_TOKEN TELEGRAM_API_ROOT
# Sessions take their environment from the daemon, not from us: a relay on another state dir
# (a second bot, or a self-hosted Bot API) hands that dir to the sessions it starts.
# Usage: --settings "$(tg_settings '<extra JSON members>')"
tg_settings() {
  local m=("$@")
  # json.dumps: the path goes into JSON as a value, whatever characters it holds
  [ "$TG_DIR" != "$HOME/.claude/channels/telegram" ] && \
    m+=("\"env\":{\"TELEGRAM_STATE_DIR\":$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$TG_DIR")}")
  local IFS=,; printf '{%s}' "${m[*]}"
}
CLAUDE_TG_STATE="$HOME/.local/state/claude-tg"
CLAUDE_TG_QUIT="$CLAUDE_TG_STATE/quit"         # stops claude-tg-loop.sh
mkdir -p "$CLAUDE_TG_STATE/sessions"
