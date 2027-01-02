"""CLI entrypoint for Mục 1008 · D-1292 (STT-AB-HARNESS-1)."""

from __future__ import annotations

import argparse
import asyncio
import sys
from pathlib import Path

from eval.stt_ab.privacy import SttAbError
from eval.stt_ab.runner import load_manifest, recompute_report, run_regrade, run_stt_ab


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="STT A/B evaluation harness (0051 T005).")
    sub = parser.add_subparsers(dest="cmd", required=True)

    run_p = sub.add_parser("run", help="Run STT A/B harness (requires --max-usd and external --out-dir).")
    run_p.add_argument("--manifest", required=True, type=Path)
    run_p.add_argument("--out-dir", required=True, type=Path)
    run_p.add_argument("--max-usd", required=True, type=float)
    run_p.add_argument("--baseline", default="whisper-1")
    run_p.add_argument("--candidate", default="gpt-transcribe")
    run_p.add_argument("--rounds", type=int, default=3)
    run_p.add_argument("--regrade", action="store_true")

    rep_p = sub.add_parser("report", help="Recompute report from saved ledgers (0 provider calls).")
    rep_p.add_argument("--manifest", required=True, type=Path)
    rep_p.add_argument("--out-dir", required=True, type=Path)
    rep_p.add_argument("--baseline", default="whisper-1")
    rep_p.add_argument("--candidate", default="gpt-transcribe")
    rep_p.add_argument("--max-usd", type=float, default=None)

    args = parser.parse_args(argv)
    try:
        samples = load_manifest(args.manifest)
        if args.cmd == "report":
            recompute_report(
                samples=samples,
                out_dir=args.out_dir,
                baseline_model=args.baseline,
                candidate_model=args.candidate,
                max_usd=args.max_usd,
            )
            return 0
        asyncio.run(
            run_stt_ab(
                samples=samples,
                out_dir=args.out_dir,
                max_usd=args.max_usd,
                baseline_model=args.baseline,
                candidate_model=args.candidate,
                rounds=args.rounds,
            )
        )
        if args.regrade:
            asyncio.run(
                run_regrade(
                    samples=samples,
                    out_dir=args.out_dir,
                    max_usd=args.max_usd,
                    baseline_model=args.baseline,
                    candidate_model=args.candidate,
                )
            )
        return 0
    except SttAbError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    except Exception as exc:
        # Raw messages can hold a file name, a transcript or provider text.
        print(f"ERROR: {type(exc).__name__}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
