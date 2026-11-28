#!/usr/bin/env python3
"""Warning-only doc lint for scripts/verify.sh (check `docs`).

Prints one problem per line and exits 1 if there is any:
  - a relative markdown link, or a `path.md#anchor` in backticks, to a missing file/heading;
  - a CLAUDE.md over its size budget (they are loaded into every agent's context);
  - a tracked .md file that the root CLAUDE.md "Documentation map" does not list.
Run from the repo root.
"""
import os
import re
import subprocess
import sys

BUDGETS = {"CLAUDE.md": 14336, "backend/CLAUDE.md": 14336, "frontend/CLAUDE.md": 6144}

files = [
    f for f in subprocess.run(
        ["git", "ls-files", "-co", "--exclude-standard", "*.md"],
        capture_output=True, text=True, check=True).stdout.split()
    if "node_modules/" not in f
]
problems = []
_anchors = {}


def slug(heading):
    h = heading.strip().lower().replace("`", "")
    h = re.sub(r"[^\w\- ]", "", h)
    return h.replace(" ", "-")


def anchors(path):
    if path not in _anchors:
        with open(path, encoding="utf-8") as fh:
            _anchors[path] = {slug(m.group(1)) for m in re.finditer(r"^#+ (.*)$", fh.read(), re.M)}
    return _anchors[path]


def check(src, path, frag, shown):
    if not os.path.exists(path):
        problems.append(f"{src}: missing {shown}")
    elif frag and path.endswith(".md") and frag not in anchors(path):
        problems.append(f"{src}: bad anchor {shown}")


for f in files:
    with open(f, encoding="utf-8") as fh:
        text = re.sub(r"```.*?```", "", fh.read(), flags=re.S)
    for m in re.finditer(r"\]\(([^)\s]+)\)", text):
        target = m.group(1)
        if re.match(r"[a-z]+:", target):
            continue
        path, _, frag = target.partition("#")
        full = os.path.normpath(os.path.join(os.path.dirname(f), path)) if path else f
        check(f, full, frag, target)
    for m in re.finditer(r"`((?:backend|frontend|infra)/[\w./-]+\.md)(?:#([\w-]+))?`", text):
        check(f, m.group(1), m.group(2), m.group(0))

for path, budget in BUDGETS.items():
    if os.path.exists(path) and os.path.getsize(path) > budget:
        problems.append(f"{path}: {os.path.getsize(path)} bytes, budget {budget}")

with open("CLAUDE.md", encoding="utf-8") as fh:
    root = fh.read()
doc_map = root[root.find("## Documentation map"):]
for f in files:
    if f.startswith((".claude/", ".codex/")) or "/design/" in f:
        continue
    if f"`{f}`" not in doc_map:
        problems.append(f"{f}: not in the CLAUDE.md documentation map")

print("\n".join(problems))
sys.exit(1 if problems else 0)
