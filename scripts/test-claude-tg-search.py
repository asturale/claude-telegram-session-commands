#!/usr/bin/env python3
"""Self-check of `claude-tg-resume search` (/search): python3 test-claude-tg-search.py
Matches on requests and Telegram replies only, all words, newest first, forks and side tasks
left out, an open session as use-<pid>. Runs in a temporary HOME, no model calls."""
import json, os, re, subprocess, tempfile, time
from pathlib import Path

home = Path(tempfile.mkdtemp())
project = home / ".claude/projects" / re.sub(r"[^A-Za-z0-9]", "-", str(home.resolve()))
project.mkdir(parents=True)
tg = home / "tg"
tg.mkdir()


def conv(sid, first, *rest, reply=None, tool=None, age=0, where=project):
    lines = [{"type": "user", "message": {"content": first}}]
    lines += [{"type": "user", "message": {"content": r}} for r in rest]
    if reply:
        lines.append({"type": "assistant", "message": {"content": [
            {"type": "tool_use", "name": "mcp__plugin_telegram_telegram__reply", "input": {"text": reply}}]}})
    if tool:
        lines.append({"type": "user", "message": {"content": [{"type": "tool_result", "content": tool}]}})
    where.mkdir(parents=True, exist_ok=True)
    f = where / f"{sid}.jsonl"
    f.write_text("".join(json.dumps(x) + "\n" for x in lines))
    t = time.time() - age
    os.utime(f, (t, t))


conv("aaaa", "put the Indeed jobs on the site", reply="Done: the vacatures come from Indeed now", age=10)
conv("aaaa-old-fork", "put the Indeed jobs on the site", "vacatures too", age=500)
conv("bbbb", "fix the mail", tool="log line: indeed vacatures", age=20)                 # only in tool output
conv("cccc", "Side task (/btw): indeed vacatures", age=30)                               # side task
conv("dddd", "other topic", "what about vacatures on indeed?", age=40)                   # open session
wt = project.parent / f"{project.name}-repo--claude-worktrees-x"                          # ended in a worktree
conv("eeee", '<channel source="plugin:telegram:telegram">indeed vacatures in a worktree</channel>', age=15, where=wt)
conv("ffff", "Review this change: indeed vacatures", age=12, where=wt)                    # no Telegram: out
(tg / "relay-state.json").write_text(json.dumps({"sessions": [{"sessionId": "dddd", "pid": 4242}]}))
(tg / "relay.sock").touch()

env = {**os.environ, "HOME": str(home), "TELEGRAM_STATE_DIR": str(tg), "CLAUDE_TG_TITLE_MODEL": ""}
env.pop("CLAUDE_TG_CWD", None)
script = Path(__file__).resolve().parent / "claude-tg-resume"
out = subprocess.run([str(script), "search", "INDEED", "vacatures"], capture_output=True, text=True, env=env, timeout=60)
rows = [l.split("\t") for l in out.stdout.splitlines()]
assert out.returncode == 0, out.stderr
assert [r[0] for r in rows] == ["aaaa", "eeee", "use-4242"], rows  # newest first; fork, tool output, side task out
assert "put the Indeed jobs on the site" in rows[0][1], rows[0]
assert rows[0][2].lower().startswith("put the indeed"), rows[0][2]   # snippet around the first word
assert rows[2][1].startswith("● ") and rows[2][1].endswith("(open)"), rows[2]
none = subprocess.run([str(script), "search", "indeed", "nowhere"], capture_output=True, text=True, env=env, timeout=60)
assert none.stdout == "", none.stdout
print("ok")
