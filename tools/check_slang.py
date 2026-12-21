#!/usr/bin/env python3
"""Score a model's answers to the slang cases.

Usage:
    python3 tools/check_slang.py answers.tsv [more.tsv ...]

Each answers file has one line per case: the case number, a tab, the English
that was given. A case is flagged when the English contains one of the words
listed as wrong for it (the literal mistake), or when it was skipped. Flagged
cases need a human look; an unflagged case is not proof the answer is good.

Standard library only.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cases = json.loads((ROOT / "testdata" / "slang" / "cases.json").read_text(encoding="utf-8"))
    for path in sys.argv[1:]:
        answers = {}
        for line in Path(path).read_text(encoding="utf-8").splitlines():
            num, _, text = line.partition("\t")
            if num.strip().isdigit():
                answers[int(num)] = text.strip()
        flagged = []
        for case in cases:
            got = answers.get(case["id"])
            if got is None:
                flagged.append((case, "(no answer)", "missing"))
            elif got == "SKIP":
                flagged.append((case, got, "skipped"))
            else:
                hits = [w for w in case["wrong"] if re.search(r"\b" + re.escape(w), got, re.IGNORECASE)]
                if hits:
                    flagged.append((case, got, "contains " + ", ".join(hits)))
        print(f"{path}: {len(cases) - len(flagged)} of {len(cases)} not flagged")
        for case, got, why in flagged:
            print(f"  {case['id']:>2} [{case['source']}] {case['fr']}")
            print(f"       means: {case['means']}")
            print(f"       given: {got}   <- {why}")


if __name__ == "__main__":
    main()
