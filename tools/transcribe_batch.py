#!/usr/bin/env python3
"""Transcribe a clip with Soniox in batch mode and score it against the reference.

Batch ("async") mode is what a cloud session can run. It shows how well Soniox
copes with real mealtime French and how well it separates speakers. It says
nothing about live latency, which has to be measured on the phone or PC.

Usage:
    python3 tools/transcribe_batch.py testdata/clips/ESLO2_REPAS_1330_600-900.wav
    python3 tools/transcribe_batch.py CLIP.wav --context glossary/transcription_context.json

With --context, the glossary is sent to Soniox as recognition context and the
result is saved separately, so the two runs can be compared.

Reads the key from SONIOX_API_KEY. In a cloud session where the key is saved as
a network secret, leave the variable unset: a placeholder is sent and the
session's proxy swaps in the real key.

Writes testdata/stt/<clip>.soniox.json (gitignored) and prints the scores.
The uploaded audio and the transcription are deleted from Soniox afterwards.
Each real transcription adds a line to costs/log.csv (see tools/costs.py).

Standard library only.
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.request
import uuid
import wave
from pathlib import Path

import costs

API = "https://api.soniox.com/v1"
MODEL = "stt-async-v6"
ROOT = Path(__file__).resolve().parent.parent


def call(method: str, path: str, body: bytes | None = None, content_type: str | None = None):
    key = os.environ.get("SONIOX_API_KEY", "proxy-injected")
    req = urllib.request.Request(API + path, data=body, method=method)
    req.add_header("Authorization", f"Bearer {key}")
    if content_type:
        req.add_header("Content-Type", content_type)
    try:
        with urllib.request.urlopen(req, timeout=300) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as err:
        sys.exit(f"Soniox {method} {path} failed: HTTP {err.code} {err.read().decode('utf-8', 'replace')[:500]}")
    return json.loads(raw) if raw else None


def upload(path: Path) -> str:
    boundary = uuid.uuid4().hex
    head = (
        f"--{boundary}\r\n"
        f'Content-Disposition: form-data; name="file"; filename="{path.name}"\r\n'
        "Content-Type: audio/wav\r\n\r\n"
    ).encode()
    body = head + path.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    return call("POST", "/files", body, f"multipart/form-data; boundary={boundary}")["id"]


def transcribe(path: Path, context: dict | None = None) -> dict:
    file_id = upload(path)
    job_id = None
    try:
        config = {
            "model": MODEL,
            "file_id": file_id,
            "language_hints": ["fr", "en"],
            "enable_speaker_diarization": True,
            "enable_language_identification": True,
        }
        if context:
            config["context"] = context
        job = call("POST", "/transcriptions", json.dumps(config).encode(), "application/json")
        job_id = job["id"]
        started = time.time()
        while True:
            status = call("GET", f"/transcriptions/{job_id}")
            if status["status"] == "completed":
                break
            if status["status"] == "error":
                sys.exit(f"Soniox transcription failed: {status.get('error_message')}")
            time.sleep(2)
        result = call("GET", f"/transcriptions/{job_id}/transcript")
        result["processing_seconds"] = round(time.time() - started, 1)
        return result
    finally:
        if job_id:
            call("DELETE", f"/transcriptions/{job_id}")
        call("DELETE", f"/files/{file_id}")


# --- scoring ---------------------------------------------------------------

FILLERS = {"euh", "hm", "hum", "mh", "mm", "ben", "bah", "hein", "ah", "oh", "eh"}


def words(text: str) -> list[str]:
    text = unicodedata.normalize("NFC", text.lower()).replace("’", "'")
    out = []
    for raw in re.findall(r"[\w'-]+", text):
        if raw.endswith("-"):  # a word the speaker cut off
            continue
        for part in raw.replace("'", "' ").split():
            part = part.strip("-'")
            if part and part not in FILLERS:
                out.append(part)
    return out


def edit_distance(ref: list[str], hyp: list[str]) -> int:
    prev = list(range(len(hyp) + 1))
    for i, r in enumerate(ref, 1):
        cur = [i]
        for j, h in enumerate(hyp, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (r != h)))
        prev = cur
    return prev[-1]


def group_tokens(tokens: list[dict]) -> list[dict]:
    """Join Soniox sub-word tokens into runs by the same speaker."""
    runs: list[dict] = []
    for tok in tokens:
        if "start_ms" not in tok:
            continue
        spk = str(tok.get("speaker", "?"))
        if runs and runs[-1]["speaker"] == spk and tok["start_ms"] - runs[-1]["end_ms"] < 1500:
            runs[-1]["text"] += tok["text"]
            runs[-1]["end_ms"] = tok["end_ms"]
        else:
            runs.append({"speaker": spk, "start_ms": tok["start_ms"], "end_ms": tok["end_ms"], "text": tok["text"]})
    return runs


def score(tokens: list[dict], reference: dict) -> dict:
    segs = reference["segments"]
    tokens = [t for t in tokens if "start_ms" in t and not t.get("is_audio_event")]
    ref_words = [w for s in segs for w in words(s["text"])]

    # The reference only covers the people at the table. Anything Soniox hears
    # while nobody in the reference is speaking (a television, for example) is
    # counted separately, so that it does not swamp the word error rate.
    def at_table(tok: dict) -> bool:
        mid = (tok["start_ms"] + tok["end_ms"]) / 2000
        return any(s["start"] - 0.5 <= mid <= s["end"] + 0.5 for s in segs)

    inside = [t for t in tokens if at_table(t)]
    hyp_words = words("".join(t["text"] for t in inside))
    all_words = words("".join(t["text"] for t in tokens))
    errors = edit_distance(ref_words, hyp_words)

    # Speaker separation: for each Soniox token, which reference speaker was
    # talking alone at that moment? Tokens that fall in overlapped or
    # untranscribed stretches are left out.
    solo = [s for s in segs if not s["overlap"]]
    table: dict[str, dict[str, float]] = {}
    for tok in tokens:
        if "start_ms" not in tok or not tok["text"].strip():
            continue
        mid = (tok["start_ms"] + tok["end_ms"]) / 2000
        hit = next((s for s in solo if s["start"] <= mid <= s["end"]), None)
        if hit is None:
            continue
        dur = max(tok["end_ms"] - tok["start_ms"], 1) / 1000
        row = table.setdefault(str(tok.get("speaker", "?")), {})
        row[hit["speaker"]] = row.get(hit["speaker"], 0.0) + dur
    total = sum(sum(r.values()) for r in table.values()) or 1.0
    agree = sum(max(r.values()) for r in table.values())
    return {
        "reference_words": len(ref_words),
        "soniox_words": len(hyp_words),
        "soniox_words_while_nobody_at_the_table_spoke": len(all_words) - len(hyp_words),
        "word_error_rate_pct": round(100 * errors / max(len(ref_words), 1), 1),
        "reference_speakers": len({s["speaker"] for s in segs}),
        "soniox_speakers": len(table),
        "speaker_agreement_pct": round(100 * agree / total, 1),
        "speaker_table_seconds": {k: {a: round(b, 1) for a, b in v.items()} for k, v in sorted(table.items())},
    }


def main() -> None:
    args = sys.argv[1:]
    context = None
    if "--context" in args:
        i = args.index("--context")
        context = json.loads(Path(args[i + 1]).read_text(encoding="utf-8"))
        del args[i:i + 2]
    if len(args) != 1:
        sys.exit(__doc__)
    wav = Path(args[0]).resolve()
    ref_path = wav.with_suffix(".json")
    if not wav.exists() or not ref_path.exists():
        sys.exit("Give the path to a clip made by 'fetch_testdata.py clip' (the .wav with its .json beside it).")
    out = ROOT / "testdata" / "stt" / f"{wav.stem}{'.context' if context else ''}.soniox.json"
    if out.exists():
        result = json.loads(out.read_text(encoding="utf-8"))
        print(f"using saved transcription {out.relative_to(ROOT)}")
    else:
        result = transcribe(wav, context)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        with wave.open(str(wav)) as fh:
            seconds = fh.getnframes() / fh.getframerate()
        costs.log_soniox(f"batch transcription of {wav.stem}{' with glossary' if context else ''}", "stt-async", seconds)
        print(f"transcribed in {result['processing_seconds']} s, saved {out.relative_to(ROOT)}")
    reference = json.loads(ref_path.read_text(encoding="utf-8"))
    print(json.dumps(score(result["tokens"], reference), ensure_ascii=False, indent=1))
    print("\nFirst 25 runs as Soniox heard them:")
    for run in group_tokens(result["tokens"])[:25]:
        print(f"  {run['start_ms'] / 1000:6.1f}  S{run['speaker']:<2} {run['text'].strip()}")


if __name__ == "__main__":
    main()
