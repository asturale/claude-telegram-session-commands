#!/usr/bin/env python3
"""Self-check of the recap excerpt in claude-tg-resume: python3 test-claude-tg-resume.py
The first request (the goal) and the latest messages whole, the middle dropped."""
import json, tempfile
from pathlib import Path

src = (Path(__file__).resolve().parent / "claude-tg-resume").read_text()
ns = {"__file__": str(Path(__file__).resolve().parent / "claude-tg-resume")}
exec(src[:src.index("\nif len(sys.argv) < 2:")], ns)  # the helpers only, not the command handling

with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as f:
    f.write(json.dumps({"type": "user", "message": {"content": "GOAL build the site"}}) + "\n")
    for i in range(40):
        f.write(json.dumps({"type": "user", "message": {"content": f"request {i}"}}) + "\n")
        reply = f"reply {i} " + "x" * 900 + (" OPEN: check it on your phone" if i == 39 else "")
        f.write(json.dumps({"type": "assistant", "message": {"content": [
            {"type": "tool_use", "name": "mcp__plugin_telegram_telegram__reply", "input": {"text": reply}}]}}) + "\n")

t = ns["excerpt"](Path(f.name), limit=5000, part=3000, recent=True)
lines = t.split("\n")
assert lines[0] == "User: GOAL build the site", lines[0]
assert lines[1] == "…", lines[1]
assert lines[-1].endswith("OPEN: check it on your phone"), lines[-1][-60:]  # the last reply is not cut
assert "request 0" not in t and "request 39" in t
assert len(t) <= 5000 + 600, len(t)
# Short conversation: everything, no gap.
short = ns["excerpt"](Path(f.name), limit=10**6, part=3000, recent=True)
assert "…" not in short.split("\n") and "request 0" in short
Path(f.name).unlink()
print("ok")
