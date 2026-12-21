#!/usr/bin/env python3
"""Cost log and cost projection.

Every test that uses a paid service adds a line to costs/log.csv. Prices come
from costs/prices.json. Everything here is an estimate at list price; the real
figures are in the Soniox console (Usage) and the Claude Console (billing).

Usage:
    python3 tools/costs.py report            what the tests have cost, and a projection
    python3 tools/costs.py report --hours 4  projection for a four-hour evening

Other tools call log_soniox() and log_claude() to add lines.

Standard library only.
"""
from __future__ import annotations

import csv
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PRICES = ROOT / "costs" / "prices.json"
LOG = ROOT / "costs" / "log.csv"
FIELDS = ["date_utc", "what", "service", "model", "quantity", "unit", "est_usd", "basis", "note"]


def prices() -> dict:
    return json.loads(PRICES.read_text(encoding="utf-8"))


def _append(row: dict) -> None:
    new = not LOG.exists()
    LOG.parent.mkdir(parents=True, exist_ok=True)
    with LOG.open("a", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=FIELDS)
        if new:
            writer.writeheader()
        writer.writerow(row)


def log_soniox(what: str, mode: str, audio_seconds: float, note: str = "") -> float:
    """mode is 'stt-async' (batch) or 'stt-rt' (live)."""
    usd = audio_seconds / 3600 * prices()["soniox_usd_per_audio_hour"][mode]
    _append({
        "date_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "what": what, "service": "soniox", "model": mode,
        "quantity": round(audio_seconds, 1), "unit": "audio seconds",
        "est_usd": round(usd, 5), "basis": "audio length at list price", "note": note,
    })
    return usd


def claude_usd(model: str, usage: dict) -> float:
    """usage is the 'usage' object the Claude API returns with each reply."""
    p = prices()["claude_usd_per_million_tokens"][model]
    return (
        usage.get("input_tokens", 0) * p["input"]
        + usage.get("output_tokens", 0) * p["output"]
        + usage.get("cache_read_input_tokens", 0) * p["cache_read"]
        + usage.get("cache_creation_input_tokens", 0) * p["cache_write"]
    ) / 1e6


def log_claude(what: str, model: str, usage: dict, note: str = "") -> float:
    usd = claude_usd(model, usage)
    tokens = sum(usage.get(k, 0) for k in (
        "input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"))
    _append({
        "date_utc": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
        "what": what, "service": "claude", "model": model,
        "quantity": tokens, "unit": "tokens",
        "est_usd": round(usd, 5), "basis": "reported token usage at list price", "note": note,
    })
    return usd


# --- projection --------------------------------------------------------------
#
# What one hour at the table would cost. The transcription line is simple: it is
# charged by the hour of audio. The interpreting line depends on how the app
# calls the model, so the assumptions are spelled out here. They are guesses
# until the test page on the phone reports real usage; replace them then.
#
# Measured from the three test meals (testdata/SOURCES.md): 164 to 222 French
# words a minute, 24 to 37 short segments a minute. After joining fragments the
# interpreter is called roughly 15 to 25 times a minute.

ASSUMPTIONS = {
    "calls_per_hour": (900, 1200, 1500),        # low, middle, high
    "context_tokens_per_call": 3000,            # instructions, glossary and the last few minutes
    "new_tokens_per_call": 60,                  # the new French turn plus the previous answer
    "spoken_output_tokens_per_call": 25,        # the English that is whispered
    # Opus 5.5 cannot turn its private reasoning off; it is charged as output.
    # Sonnet 5.5 and Haiku 5.5 can run without it.
    "reasoning_tokens_per_call": {
        "claude-opus-5-5": (10, 40, 90),
        "claude-sonnet-5-5": (0, 0, 30),
        "claude-haiku-5-5": (0, 0, 30),
    },
    "context_rebuilds_per_hour": 12,            # old conversation is dropped now and then
}


def interpreting_usd_per_hour(model: str, level: int, cached: bool = True) -> float:
    a = ASSUMPTIONS
    p = prices()["claude_usd_per_million_tokens"][model]
    calls = a["calls_per_hour"][level]
    out = a["spoken_output_tokens_per_call"] + a["reasoning_tokens_per_call"][model][level]
    if cached:
        per_call = (a["context_tokens_per_call"] * p["cache_read"]
                    + a["new_tokens_per_call"] * p["cache_write"]
                    + out * p["output"])
        rebuilds = a["context_rebuilds_per_hour"] * a["context_tokens_per_call"] * p["cache_write"]
    else:
        per_call = (a["context_tokens_per_call"] + a["new_tokens_per_call"]) * p["input"] + out * p["output"]
        rebuilds = 0
    return (calls * per_call + rebuilds) / 1e6


def report(hours: float) -> None:
    pr = prices()
    gbp = pr["usd_to_gbp"]
    print(f"Prices as of {pr['as_of']}, list price, converted at $1 = £{gbp}. Estimates only.\n")

    print("Spent on tests so far")
    total = 0.0
    if LOG.exists():
        with LOG.open(encoding="utf-8") as fh:
            for row in csv.DictReader(fh):
                usd = float(row["est_usd"])
                total += usd
                print(f"  {row['date_utc']}  {row['service']:7} {row['model']:18} "
                      f"{row['quantity']:>9} {row['unit']:14} ${usd:.4f}  {row['what']}")
    print(f"  total about ${total:.2f} (£{total * gbp:.2f})\n")

    live = pr["soniox_usd_per_audio_hour"]["stt-rt"]
    print(f"Projection for one {hours:g}-hour evening")
    print(f"  Transcription (Soniox, live)            £{live * hours * gbp:.2f}")
    for model in pr["claude_usd_per_million_tokens"]:
        low, mid, high = (interpreting_usd_per_hour(model, i) * hours * gbp for i in range(3))
        raw = interpreting_usd_per_hour(model, 1, cached=False) * hours * gbp
        print(f"  Interpreting on {model:18} £{mid:.2f}  (range £{low:.2f} to £{high:.2f}; "
              f"£{raw:.2f} if the app did not reuse context)")
    print("  Voice in the ear (the phone's own voices) free")
    print("\nThe interpreting figures rest on the assumptions at the top of the projection")
    print("section in tools/costs.py. They are not measured yet.")


def main() -> None:
    args = sys.argv[1:]
    if not args or args[0] != "report":
        sys.exit(__doc__)
    hours = float(args[args.index("--hours") + 1]) if "--hours" in args else 3.0
    report(hours)


if __name__ == "__main__":
    main()
