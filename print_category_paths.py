#!/usr/bin/env python3
"""Print category trees: indented by depth, or full paths with --flat.

Writes to category_tree.txt (or category_paths.txt with --flat) by default and prints the same to stdout.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def iter_hierarchy_lines(node: dict, depth: int, tabs_per_level: int):
    title = (node.get("title") or "").strip()
    child_depth = depth
    if title:
        yield "\t" * (depth * tabs_per_level) + title
        child_depth = depth + 1
    for child in node.get("catalogs") or []:
        if isinstance(child, dict):
            yield from iter_hierarchy_lines(child, child_depth, tabs_per_level)


def iter_full_paths(node: dict, ancestors: list[str]):
    title = (node.get("title") or "").strip()
    chain = ancestors + [title] if title else list(ancestors)
    if chain:
        yield " > ".join(chain)
    for child in node.get("catalogs") or []:
        if not isinstance(child, dict):
            continue
        yield from iter_full_paths(child, chain if title else ancestors)


def main() -> int:
    p = argparse.ArgumentParser(
        description="Print Vinted-style categories: indented tree (default) or full paths (--flat)."
    )
    p.add_argument(
        "-i",
        "--input",
        type=Path,
        default=Path("categories.json"),
        help="Path to categories.json (default: ./categories.json)",
    )
    p.add_argument(
        "-o",
        "--output",
        type=Path,
        default=None,
        help="Output file (default: category_tree.txt, or category_paths.txt with --flat)",
    )
    p.add_argument(
        "--flat",
        action="store_true",
        help="Print full path per line (A > B > C) instead of an indented tree",
    )
    p.add_argument(
        "--indent",
        type=int,
        default=1,
        metavar="N",
        help="Tab characters per depth level for tree output (default: 1)",
    )
    args = p.parse_args()

    raw = args.input.read_text(encoding="utf-8")
    if not raw.strip():
        print(
            f"error: {args.input} is empty — save your JSON in the editor if it is only open as an unsaved buffer.",
            file=sys.stderr,
        )
        return 1

    data = json.loads(raw)
    roots = data.get("catalogs") or []
    lines: list[str] = []
    for root in roots:
        if not isinstance(root, dict):
            continue
        if args.flat:
            lines.extend(iter_full_paths(root, []))
        else:
            lines.extend(iter_hierarchy_lines(root, 0, max(1, args.indent)))

    text = "\n".join(lines) + ("\n" if lines else "")
    out_path = args.output
    if out_path is None:
        out_path = Path("category_paths.txt" if args.flat else "category_tree.txt")
    out_path.write_text(text, encoding="utf-8")
    print(f"wrote {len(lines)} lines to {out_path}", file=sys.stderr)
    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
