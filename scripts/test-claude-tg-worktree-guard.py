#!/usr/bin/env python3
"""Self-check: python3 scripts/test-claude-tg-worktree-guard.py"""
import json, subprocess, tempfile
from pathlib import Path

hook = str(Path(__file__).with_name("claude-tg-worktree-guard"))


def run(ev):
    out = subprocess.run([hook], input=json.dumps(ev), capture_output=True, text=True, check=True).stdout.strip()
    return json.loads(out)["hookSpecificOutput"]["decision"] if out else None


repo = Path(tempfile.mkdtemp()) / "repo"
git = lambda *a: subprocess.run(["git", "-C", str(repo), *a], check=True, capture_output=True)
repo.mkdir()
git("init", "-q")
git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "init")
wt = repo / ".claude/worktrees/x"
git("worktree", "add", "-q", str(wt), "-b", "x")

ev = {"hook_event_name": "PermissionRequest", "tool_name": "EnterWorktree", "cwd": "/"}
d = run({**ev, "tool_input": {"path": str(wt)}})
assert d["behavior"] == "deny" and f"`cd {repo.resolve()}`" in d["message"], d
# Not a worktree, or no path: still denied (it would hang), with the general hint.
for inp in ({"path": "/nonexistent"}, {"name": "new"}):
    d = run({**ev, "tool_input": inp})
    assert d["behavior"] == "deny" and "cd" in d["message"], d
# Other tools: no decision.
assert run({**ev, "tool_name": "Bash", "tool_input": {"command": "ls"}}) is None
print("ok")
