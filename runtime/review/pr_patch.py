"""Checks and line references for the exact reviewed diff."""

import re


def changed_lines(patch):
    old = new = None
    for row in patch.split("\n"):
        match = re.match(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", row)
        if match:
            old, new = map(int, match.groups())
        elif row.startswith("-"):
            yield "base", old
            old += 1
        elif row.startswith("+"):
            yield "head", new
            new += 1
        elif row.startswith(" "):
            old += 1
            new += 1


def ranges(lines):
    spans = []
    for line in lines:
        if spans and spans[-1][1] + 1 == line:
            spans[-1][1] = line
        else:
            spans.append([line, line])
    return ",".join(str(a) if a == b else f"{a}-{b}" for a, b in spans)


def misplaced(result, patches):
    """Identify wrong line references without echoing any model-supplied text."""
    for field in ("findings", "resolved"):
        for index, entry in enumerate(result.get(field, [])):
            side = entry["side"]
            if side not in ("head", "base") or type(entry["line"]) is not int or entry["path"] not in patches:
                raise ValueError("Unknown review reference")
            lines = [n for source, n in changed_lines(patches[entry["path"]]) if source == side]
            if entry["line"] in lines:
                continue
            if not lines:
                raise ValueError("No changed lines for this review reference")
            yield entry, {"field": field, "index": index, "allowed": ranges(lines)}
