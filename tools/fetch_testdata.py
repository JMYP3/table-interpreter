#!/usr/bin/env python3
"""Fetch and prepare real French mealtime recordings for testing.

The recordings come from open research corpora (see testdata/SOURCES.md for
licences and citations). Nothing downloaded here is committed to git.

Usage:
    python3 tools/fetch_testdata.py list
    python3 tools/fetch_testdata.py fetch [ID ...]        # default: the core set
    python3 tools/fetch_testdata.py clip ID START END     # seconds; needs ffmpeg

Outputs (all under testdata/, which is gitignored apart from SOURCES.md):
    raw/<ID>.mp4 and raw/<ID>.trs     original audio and Transcriber transcript
    parsed/<ID>.json                  reference transcript as timed segments
    clips/<ID>_<START>-<END>.wav      16 kHz mono clip ready to stream to an STT
    clips/<ID>_<START>-<END>.json     the reference segments inside that clip

Standard library only.
"""
from __future__ import annotations

import argparse
import json
import shutil
import statistics
import subprocess
import sys
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "testdata"
HF = "https://huggingface.co/datasets/BrunoHays/ESLO/resolve/main"

# ESLO2 "repas" module: meals recorded at home in Orléans from 2008 onwards.
# Speaker codes ending MER/PER/FRE/SOE/FIL/FIE/FEM/BPER are the recorded
# person's mother, father, brother, sister, son, daughter, wife, and beau-pere
# (which can mean stepfather or father-in-law).
CATALOG = {
    "ESLO2_REPAS_1266": {
        "split": "train",
        "core": True,
        "note": "Family of five (parents, three siblings), 21 min, moderate pace.",
    },
    "ESLO2_REPAS_1268": {
        "split": "test",
        "core": True,
        "note": "Family of five (mother, four siblings), 22 min, fast.",
    },
    "ESLO2_REPAS_1330": {
        "split": "train",
        "core": True,
        "note": "Couple with a mother and a beau-pere (stepfather or father-in-law), 90 min.",
    },
    "ESLO2_REPAS_1270": {
        "split": "train",
        "core": False,
        "note": "Family of four, 29 min, very fast with heavy overlap. Stress test.",
    },
    "ESLO2_REPAS_1261": {
        "split": "train",
        "core": False,
        "note": "Five to six friends, 20 min. Non-family voices for variety.",
    },
}


def download(url: str, dest: Path) -> None:
    if dest.exists() and dest.stat().st_size > 0:
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    print(f"  downloading {dest.name} ...", flush=True)
    with urllib.request.urlopen(url, timeout=120) as resp, open(tmp, "wb") as out:
        shutil.copyfileobj(resp, out, length=1 << 20)
    tmp.replace(dest)


def parse_trs(path: Path) -> dict:
    """Turn a Transcriber .trs file into timed, speaker-labelled segments."""
    text = path.read_bytes().decode("iso-8859-1")
    # Drop the DOCTYPE (it points at a DTD we do not have) and the encoding
    # declaration (we re-encode as UTF-8 below).
    lines = [ln for ln in text.splitlines() if not ln.startswith(("<?xml", "<!DOCTYPE"))]
    root = ET.fromstring("\n".join(lines).encode("utf-8"))

    names = {s.get("id"): s.get("name") for s in root.iter("Speaker")}
    duration = max(float(s.get("endTime")) for s in root.iter("Section"))
    segments: list[dict] = []

    for turn in root.iter("Turn"):
        speakers = [names.get(s, s) for s in (turn.get("speaker") or "").split()]
        if not speakers:
            continue  # untranscribed stretch (noise, silence)
        overlap = len(speakers) > 1
        turn_end = float(turn.get("endTime"))
        state = {"start": float(turn.get("startTime")), "who": 0, "words": []}
        pending: list[dict] = []  # segments since the last Sync, awaiting an end time

        def close_current() -> None:
            words = " ".join(" ".join(state["words"]).split())
            if words:
                pending.append({
                    "start": state["start"],
                    "speaker": speakers[min(state["who"], len(speakers) - 1)],
                    "text": words,
                    "overlap": overlap,
                })
            state["words"] = []

        def settle(end: float) -> None:
            for seg in pending:
                seg["end"] = end
                segments.append(seg)
            pending.clear()

        if turn.text:
            state["words"].append(turn.text)
        for child in turn:
            if child.tag == "Sync":
                close_current()
                settle(float(child.get("time")))
                state["start"] = float(child.get("time"))
            elif child.tag == "Who":
                close_current()
                state["who"] = int(child.get("nb", "1")) - 1
            # Event, Comment and Background tags carry no speech: skip them.
            if child.tail:
                state["words"].append(child.tail)
        close_current()
        settle(turn_end)

    segments.sort(key=lambda s: (s["start"], s["end"]))
    for seg in segments:
        seg["start"] = round(seg["start"], 3)
        seg["end"] = round(seg["end"], 3)
    return {"duration": duration, "speakers": sorted(set(names.values())), "segments": segments}


def stats(parsed: dict) -> dict:
    segs = parsed["segments"]
    minutes = parsed["duration"] / 60
    durations = [s["end"] - s["start"] for s in segs]
    words = sum(len(s["text"].split()) for s in segs)
    talk: dict[str, float] = {}
    for s, d in zip(segs, durations):
        talk[s["speaker"]] = talk.get(s["speaker"], 0.0) + d
    total = sum(talk.values()) or 1.0
    return {
        "minutes": round(minutes, 1),
        "active_speakers": sum(1 for v in talk.values() if v / total >= 0.05),
        "segments_per_min": round(len(segs) / minutes, 1),
        "words_per_min": round(words / minutes),
        "median_segment_s": round(statistics.median(durations), 2),
        "segments_under_1s_pct": round(100 * sum(d < 1.0 for d in durations) / len(segs)),
        "overlapped_segments_pct": round(100 * sum(s["overlap"] for s in segs) / len(segs)),
    }


def cmd_list(_: argparse.Namespace) -> None:
    for rid, meta in CATALOG.items():
        flag = "core" if meta["core"] else "extra"
        print(f"{rid}  [{flag}]  {meta['note']}")


def cmd_fetch(args: argparse.Namespace) -> None:
    ids = args.ids or [rid for rid, meta in CATALOG.items() if meta["core"]]
    for rid in ids:
        if rid not in CATALOG:
            sys.exit(f"Unknown recording: {rid}. Run 'list' to see the catalogue.")
        meta = CATALOG[rid]
        print(rid)
        trs = DATA / "raw" / f"{rid}.trs"
        download(f"{HF}/transcripts_deduplicated_{meta['split']}/{rid}_C.trs", trs)
        download(f"{HF}/audio/{rid}.mp4", DATA / "raw" / f"{rid}.mp4")
        parsed = parse_trs(trs)
        parsed["id"] = rid
        out = DATA / "parsed" / f"{rid}.json"
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(parsed, ensure_ascii=False, indent=1), encoding="utf-8")
        print("  " + json.dumps(stats(parsed)))


def cmd_clip(args: argparse.Namespace) -> None:
    rid, start, end = args.id, args.start, args.end
    src = DATA / "raw" / f"{rid}.mp4"
    ref = DATA / "parsed" / f"{rid}.json"
    if not src.exists() or not ref.exists():
        sys.exit(f"Run 'fetch {rid}' first.")
    if shutil.which("ffmpeg") is None:
        sys.exit("ffmpeg is required to cut clips.")
    stem = DATA / "clips" / f"{rid}_{int(start)}-{int(end)}"
    stem.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-ss", str(start), "-to", str(end),
         "-i", str(src), "-vn", "-ac", "1", "-ar", "16000", str(stem) + ".wav"],
        check=True,
    )
    parsed = json.loads(ref.read_text(encoding="utf-8"))
    inside = [
        {**s, "start": round(s["start"] - start, 3), "end": round(s["end"] - start, 3)}
        for s in parsed["segments"]
        if s["start"] >= start and s["end"] <= end
    ]
    clip = {"id": rid, "clip_start": start, "clip_end": end, "duration": end - start, "segments": inside}
    Path(str(stem) + ".json").write_text(json.dumps(clip, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"wrote {stem.name}.wav and {stem.name}.json ({len(inside)} reference segments)")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list").set_defaults(func=cmd_list)
    p_fetch = sub.add_parser("fetch")
    p_fetch.add_argument("ids", nargs="*")
    p_fetch.set_defaults(func=cmd_fetch)
    p_clip = sub.add_parser("clip")
    p_clip.add_argument("id")
    p_clip.add_argument("start", type=float)
    p_clip.add_argument("end", type=float)
    p_clip.set_defaults(func=cmd_clip)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
