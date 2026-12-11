"""Process the AI backlog by hand: you (or an assistant such as Gemini CLI) write the replies.

The hosted job sends waiting items to the Gemini API. When that model is unavailable, this does
the same work locally, one chunk at a time, with the same prompts, the same reply checks and the
same safe write-back the runner uses.

  python -m jobs.manual pull EMAIL        # copy the workspace to manual/ (refuses while a refresh runs)
  python -m jobs.manual next              # write the next prompt to manual/prompt.txt
  python -m jobs.manual apply REPLY.json  # check the reply and save its tasks locally
  python -m jobs.manual status            # items still waiting
  python -m jobs.manual push              # send the results to the workspace

Needs the owner's .env (TURSO_API_TOKEN, TURSO_ORG). manual/ is git-ignored: it holds
private work data, so delete it when done.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

from jobs import snapshot
from jobs.admin import Platform, control
from jobs.hrana import DatabaseError
from jobs.snapshot_checkpoint import StaleSnapshot

WORK = Path("manual")
STATE = WORK / "state.json"
LOCAL, BASE = WORK / "local.db", WORK / "base.db"
PROMPT = WORK / "prompt.txt"
REVIEW_PROMPT = WORK / "review_prompt.txt"
REVIEW_BATCH = WORK / "review_batch.json"
REVIEW_PLAN = WORK / "review_batches.json"
RECOVER = ("Any chunks already saved remain in the workspace. Keep your manual/ folder and replies. Move that folder aside, pull a fresh copy, "
           "and reapply only work still pending; do not overwrite the old copy with --force.")
# Smaller than the hosted model's chunk, so each prompt is comfortable for an assistant.
DEFAULT_TOKENS = 40_000


def _state() -> dict[str, Any]:
    if not STATE.exists():
        sys.exit("Run `python -m jobs.manual pull EMAIL` first.")
    return json.loads(STATE.read_text(encoding="utf-8"))


def _remote(state: dict[str, Any]) -> Any:
    return Platform().group_db(state["db_url"])


def _open() -> tuple[Any, dict[str, Any], Any]:
    from core import localtime
    from core.db import WorkspaceDB
    from core.models import load_profile
    from jobs.settings import build_config

    state = _state()
    config = build_config(state["settings"], WORK)
    localtime.set_timezone(str(config["user"].get("timezone") or ""))
    db = WorkspaceDB(LOCAL, WORK / "backups")
    spec = load_profile(config)["briefing"]
    return db, config, spec


def _pending(db: Any) -> int:
    from core.meeting_progress import pending_count

    summary = db.get_status_summary()
    return sum(summary["unprocessed_raw"].values()) + pending_count(summary["transcripts_by_status"])


def cmd_pull(args: argparse.Namespace) -> None:
    from jobs.settings import validate

    p = Platform()
    rows = control(p).execute("SELECT db_url FROM users WHERE email = ?", (args.email.lower(),))
    if not rows:
        sys.exit(f"No user {args.email}.")
    ws = p.group_db(rows[0]["db_url"])
    if WORK.exists() and LOCAL.exists() and not args.force:
        sys.exit("manual/ already holds a pulled copy. Push it first, or pull again with --force to discard it.")
    # Stage the pull first. An active or intervening run must not leave a mixed
    # download or destroy the previous manual copy, even when replacing it.
    with tempfile.TemporaryDirectory(prefix="briefing-manual-pull-") as tmp:
        fresh = Path(tmp) / "local.db"
        try:
            snapshot.download(ws, fresh, require_idle=True)
        except StaleSnapshot as exc:
            sys.exit(str(exc))
        settings = ws.execute("SELECT data_json FROM settings WHERE id = 1")
        if not settings:
            sys.exit("This workspace has no saved settings.")
        clean = validate(json.loads(settings[0]["data_json"]), drop_unknown=True)
        shutil.rmtree(WORK, ignore_errors=True)
        WORK.mkdir()
        shutil.move(str(fresh), LOCAL)  # OS-private temp may be on a different filesystem.
        snapshot.copy(LOCAL, BASE)
        STATE.write_text(json.dumps({"db_url": rows[0]["db_url"], "settings": clean}), encoding="utf-8")
    db, _config, _spec = _open()
    print(f"Pulled. {_pending(db)} item(s) wait for the AI. Next: python -m jobs.manual next")


def cmd_next(args: argparse.Namespace) -> None:
    from app import chunk_budget
    from core.extract import get_batch, next_batch
    from core.groups import build_groups, estimate_tokens
    from core.meeting_progress import WorkKey

    db, config, spec = _open()
    limit = min(args.tokens, spec.chunk_input)
    attempted: set[WorkKey] = set()
    batch = next_batch(db, config, build_groups(db), chunk_budget(db, config, spec), spec.chunk_output,
                       limit=limit, count_tokens=estimate_tokens, attempted=attempted)
    if batch is None:
        if attempted:
            sys.exit("No remaining statement fits; no new prompt was written. Check --tokens and the model's chunk limits.")
        print("Nothing left to process. Next: python -m jobs.manual push")
        return
    batch_id, prompt = batch
    PROMPT.write_text(prompt, encoding="utf-8")
    items = len(get_batch(db, batch_id))
    print(f"Wrote {PROMPT} ({batch_id}: {items} item(s), about {estimate_tokens(prompt):,} tokens).")
    print(f"{_pending(db)} item(s) wait in total. Reply with ONE JSON object as the prompt says, save it,")
    print("then: python -m jobs.manual apply <reply file>")


def cmd_apply(args: argparse.Namespace) -> None:
    from app import print_report
    from core.extract import PatchError, apply

    db, config, _spec = _open()
    text = Path(args.file).read_text(encoding="utf-8")
    try:
        report = apply(db, config, text, salvage=args.salvage)
    except PatchError as exc:
        print(f"Rejected, nothing saved. Fix the reply and apply it again:\n{exc}")
        sys.exit(1)
    print_report(report)
    print(f"Saved locally. {_pending(db)} item(s) still wait. Next: python -m jobs.manual next")


def cmd_review_next(args: argparse.Namespace) -> None:
    from core import review
    from core.groups import estimate_tokens

    db, config, spec = _open()
    limit = min(args.tokens, spec.chunk_input)
    idx = max(0, args.index)
    # Persist the batch split on index 0 (or --rebuild) so applying batch 0 never shifts later indices.
    if idx == 0 or args.rebuild or not REVIEW_PLAN.exists():
        built = review.build(db, config, estimate_tokens, limit)
        REVIEW_PLAN.write_text(
            json.dumps([{"prompt": p, "batch": b} for p, b in built], ensure_ascii=False),
            encoding="utf-8",
        )
    plan = json.loads(REVIEW_PLAN.read_text(encoding="utf-8"))
    if not plan:
        print("Nothing to review. Next: python -m jobs.manual push")
        return
    if idx >= len(plan):
        print(f"All {len(plan)} review batch(es) done. Next: python -m jobs.manual push")
        return
    prompt, batch = plan[idx]["prompt"], plan[idx]["batch"]
    REVIEW_PROMPT.write_text(prompt, encoding="utf-8")
    REVIEW_BATCH.write_text(json.dumps(batch, ensure_ascii=False), encoding="utf-8")
    print(f"Wrote {REVIEW_PROMPT} (batch {idx + 1}/{len(plan)}: {len(batch['ids'])} item(s), about {estimate_tokens(prompt):,} tokens).")
    print("Reply with ONE JSON object as the prompt says, save it, then: python -m jobs.manual review-apply <reply file>")


def cmd_review_apply(args: argparse.Namespace) -> None:
    from core import review
    from core.extract import PatchError

    if not REVIEW_BATCH.exists():
        sys.exit("Run `python -m jobs.manual review-next` first.")
    db, config, _spec = _open()
    batch = json.loads(REVIEW_BATCH.read_text(encoding="utf-8"))
    text = Path(args.file).read_text(encoding="utf-8")
    try:
        # An older push may already have checked this pair before an item-scoped duplicate
        # changes its compatibility fence. Don't let that push see a new, unguarded close.
        with snapshot.write_lock(BASE):
            log = review.apply(db, config, text, batch)
    except (PatchError, DatabaseError) as exc:
        print(f"Rejected, nothing saved:\n{exc}")
        sys.exit(1)
    for line in log:
        print(f"  [review] {line}")
    print(f"Review saved locally ({len(log)} change(s)).")


def cmd_status(_args: argparse.Namespace) -> None:
    db, _config, _spec = _open()
    print(f"{_pending(db)} item(s) wait for the AI.")


def cmd_push(_args: argparse.Namespace) -> None:
    state = _state()
    ws = _remote(state)
    try:
        result = snapshot.write_back(ws, BASE, LOCAL, require_idle=True)
    except StaleSnapshot as exc:
        sys.exit(f"Push stopped: {exc} {RECOVER}")
    print(f"Pushed: {result.changes} change(s), {sum(result.kept_remote.values())} website edit(s) kept.")
    if result.waiting_kept_open:
        print("Duplicate survivor changed; kept open for review: " + ", ".join(result.waiting_kept_open))
    if result.renumbered:
        print(f"Renumbered to avoid clashes: {result.renumbered}")
    print("Done. Delete manual/ when you no longer need it: it holds private work data.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("pull")
    p.add_argument("email")
    p.add_argument("--force", action="store_true", help="Discard an earlier pulled copy that was not pushed.")
    p.set_defaults(func=cmd_pull)
    p = sub.add_parser("next")
    p.add_argument("--tokens", type=int, default=DEFAULT_TOKENS, help="Prompt size limit.")
    p.set_defaults(func=cmd_next)
    p = sub.add_parser("apply")
    p.add_argument("file")
    p.add_argument("--salvage", action="store_true", help="Keep the valid part of a reply that has errors.")
    p.set_defaults(func=cmd_apply)
    p = sub.add_parser("review-next")
    p.add_argument("--tokens", type=int, default=DEFAULT_TOKENS, help="Prompt size limit.")
    p.add_argument("--index", type=int, default=0, help="0-based review batch index.")
    p.add_argument("--rebuild", action="store_true", help="Rebuild the saved review batch split from current DB state.")
    p.set_defaults(func=cmd_review_next)
    p = sub.add_parser("review-apply")
    p.add_argument("file")
    p.set_defaults(func=cmd_review_apply)
    sub.add_parser("status").set_defaults(func=cmd_status)
    sub.add_parser("push").set_defaults(func=cmd_push)
    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
