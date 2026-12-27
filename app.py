from __future__ import annotations

import argparse
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable

import yaml

from connectors.chat import chat_space_id, resolve_chat_role
from connectors.drive import (
    classify_transcript_quality,
    is_excluded_title,
    materialize_all_transcript_files,
    safe_filename,
)
from core import about, localtime, review
from core.db import WorkspaceDB, utc_now_iso
from core.extract import PatchError, Report, apply, build_prompt, get_batch, next_batch, parse_reply
from core.groups import build_groups, estimate_tokens, plan_chunks
from core.meeting_briefs import build_meeting_briefs
from core.meeting_links import link_transcripts_to_series
from core.meeting_progress import WorkKey
from core.models import DailyCounter, DailyLimitReached, ModelSpec, load_profile
from core.page import apply_feedback, render
from core.prompts import BRIEFING_SCHEMA, REVIEW_SCHEMA
from core.structured import sync_structured
from core.transcripts import (
    TranscriptError,
    build_transcript_prompt,
    dump_extraction,
    extract_transcript,
    parse_extraction,
)

try:
    import pyperclip
except ImportError:
    pyperclip = None

_DATE_ONLY_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

def normalize_date_bound(value: str | None, *, is_end: bool) -> str | None:
    if not value:
        return None
    val = value.strip()
    if _DATE_ONLY_RE.match(val):
        try:
            datetime.strptime(val, "%Y-%m-%d")
        except ValueError as exc:
            raise ValueError(f"Invalid calendar date '{val}'. Expected YYYY-MM-DD.") from exc
        return localtime.day_start_utc(val, plus_days=1 if is_end else 0)
    return val


def load_config(path: str | Path = "config.yaml") -> dict[str, Any]:
    cfg_path = Path(path)
    if not cfg_path.exists():
        raise FileNotFoundError(
            f"Config file not found: {cfg_path}. Copy config.example.yaml to config.yaml and fill it in."
        )
    with cfg_path.open("r", encoding="utf-8") as f:
        config = yaml.safe_load(f)
    localtime.set_timezone(str(config.get("user", {}).get("timezone") or ""))
    return config


def get_db(config: dict[str, Any]) -> WorkspaceDB:
    st = config["storage"]
    return WorkspaceDB(db_path=st["db_path"], backup_dir=st.get("backup_dir", "backups"))


def copy_to_clipboard(text: str) -> bool:
    if pyperclip is None:
        return False
    try:
        pyperclip.copy(text)
        return True
    except Exception:
        return False


def read_from_clipboard() -> str:
    if pyperclip is None:
        raise RuntimeError("pyperclip is not installed; pass --file instead.")
    return pyperclip.paste()


def save_extracted_yaml_file(
    config: dict[str, Any],
    *,
    file_id: str,
    title: str,
    modified_time: str,
    extracted_yaml: str,
) -> Path:
    out_dir = Path(config.get("storage", {}).get("extracted_dir", "data/extracted"))
    out_dir.mkdir(parents=True, exist_ok=True)
    date_prefix = modified_time[:10] if len(modified_time) >= 10 else "undated"
    out_path = out_dir / f"{date_prefix}_{safe_filename(title)}_{file_id[:8]}.yaml"
    out_path.write_text(extracted_yaml.strip() + "\n", encoding="utf-8")
    return out_path


def run_all_syncs(
    db: WorkspaceDB, config: dict[str, Any], *, since_dt: datetime | None = None
) -> set[str]:
    """Reads every source. Returns the ones read completely."""
    from connectors.auth import build_service, get_credentials
    from connectors.calendar import sync_calendar
    from connectors.chat import sync_chat
    from connectors.drive import sync_drive_transcripts
    from connectors.github import sync_github
    from connectors.gmail import sync_gmail
    from connectors.google_windows import ReadWindows, calendar_since, chat_since, drive_floors
    from connectors.jira import sync_jira

    creds: list[Any] = []
    doc_meta: dict[str, dict[str, str]] = {}
    windows = ReadWindows(db, config)
    started = datetime.now(timezone.utc)
    drive_cfg = config.get("drive_transcripts") or {}
    use_calendar_docs = bool(
        (config.get("calendar") or {}).get("enabled")
        and drive_cfg.get("enabled")
        and drive_cfg.get("include_calendar_attachments", True)
    )
    fresh: set[str] = set()

    def google(name: str, version: str) -> Any:
        if not creds:
            creds.append(get_credentials(config))
        return build_service(creds[0], name, version)

    def calendar() -> dict[str, Any]:
        (start,) = windows.begin("calendar", calendar_since(config, since_dt, started))
        stats, found = sync_calendar(google("calendar", "v3"), db, config, since_dt=start)
        doc_meta.update(found)
        return stats

    def chat() -> dict[str, Any]:
        (start,) = windows.begin("chat", chat_since(db, since_dt, started))
        return sync_chat(google("chat", "v1"), db, config, since_dt=start)

    def drive() -> dict[str, Any]:
        changed, catchup = windows.begin("drive", *drive_floors(db, since_dt, started))
        return sync_drive_transcripts(
            google("drive", "v3"), google("docs", "v1"), db, config,
            calendar_doc_meta=doc_meta, since_dt=changed, catchup_since_dt=catchup,
            calendar_complete=not use_calendar_docs or "calendar" in fresh,
        )

    readers: dict[str, Callable[[], dict[str, Any]]] = {
        "gmail": lambda: sync_gmail(google("gmail", "v1"), db, config, since_dt=since_dt),
        "calendar": calendar,
        "chat": chat,
        "drive": drive,
        "github": lambda: sync_github(db, config, since_dt=since_dt),
        "jira": lambda: sync_jira(db, config, since_dt=since_dt),
    }
    for name, read in readers.items():
        section = config.get("drive_transcripts" if name == "drive" else name) or {}
        if not section.get("enabled", False):
            db.set_sync_value(f"source_error:{name}", "")
            continue
        print(f"[sync] {name}...")
        error = ""
        try:
            stats = read()
            print(f"       {stats}")
            # Google readers that stop early raise; the others say whether they finished.
            if not stats.get("complete", name in ("gmail", "calendar")):
                error = "not fully read, see the run output"
        except Exception as exc:
            error = str(exc).splitlines()[0] if str(exc) else type(exc).__name__
            print(f"       [{name}] ERROR: {error}")
        db.set_sync_value(f"source_error:{name}", error)
        if not error:
            db.set_sync_value(f"source_ok:{name}", utc_now_iso())
            fresh.add(name)
            if name in ("chat", "drive") or (name == "calendar" and not use_calendar_docs):
                windows.complete(name)
            if name == "drive" and use_calendar_docs and "calendar" in fresh:
                # A Calendar read can succeed before Drive fails. Keep the original event
                # window until its linked documents have also been authoritatively read.
                windows.complete("calendar")
    return fresh


def prepare(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> set[str]:
    for line in apply_feedback(db):
        print(f"[feedback] {line}")
    fresh: set[str] = set()
    if not args.no_sync:
        fresh = run_all_syncs(db, config)
        for line in sync_structured(db, config, fresh):
            print(f"[sync] {line}")
    link_transcripts_to_series(db)
    materialize_all_transcript_files(
        db, config.get("storage", {}).get("transcripts_dir", "data/transcripts")
    )
    return fresh


def make_counter(config: dict[str, Any]) -> DailyCounter:
    return DailyCounter(config["storage"].get("usage_file", "llm_usage.json"))


def chunk_budget(db: WorkspaceDB, config: dict[str, Any], spec: ModelSpec) -> int:
    """Input budget left for messages after the rules, open tasks, history and descriptions."""
    prompt, *_ = build_prompt(db, config, "B-00000000-000000-000", [])
    left = spec.chunk_input - estimate_tokens(prompt) - int(spec.chunk_input * about.SHARE)
    if left < 2000:
        raise ValueError(
            f"{spec.name}: chunk.input_tokens ({spec.chunk_input:,}) is too small, "
            "the rules and open tasks already fill it."
        )
    return left


def print_report(report: Report) -> None:
    for sign, items in (("+", report.added), ("~", report.updated), ("x", report.closed), ("o", report.reopened)):
        for item in items:
            print(f"  {sign} {item}")
    print(f"  {report.notes} note(s), {report.ignored} ignored, {report.unprocessed} item(s) from this batch still pending")
    for problem in report.skipped:
        print(f"  [!] Skipped: {problem}")


def _export_single_transcript(
    target: dict[str, Any],
    config: dict[str, Any],
    *,
    remaining: int,
    no_copy: bool = False,
) -> tuple[Path, str]:
    full_prompt = build_transcript_prompt(target, config.get("user", {}), target["raw_markdown"], projects=config.get("projects"))
    export_dir = Path(config["storage"].get("export_dir", "exports"))
    export_dir.mkdir(parents=True, exist_ok=True)
    out_file = export_dir / f"transcript_{target['file_id']}.txt"
    out_file.write_text(full_prompt, encoding="utf-8")

    copied = False if no_copy else copy_to_clipboard(full_prompt)
    print(
        f"[transcript] Exported '{target['title']}' ({target['file_id']}) "
        f"[~{len(full_prompt) // 4:,} tokens]. Remaining in window: {remaining}"
    )
    if target.get("status") == "auto_skipped":
        print(f"[transcript] Note: This doc was auto-skipped ({target.get('skip_reason')}).")
    print(f"[transcript] Saved to: {out_file}")
    if copied:
        print("[transcript] Copied to clipboard!")
    return out_file, full_prompt


def window(args: argparse.Namespace) -> dict[str, str | None]:
    return {
        "from_iso": normalize_date_bound(args.from_date, is_end=False),
        "to_iso": normalize_date_bound(args.to_date, is_end=True),
    }


def export_next_chunk(
    args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB, spec: ModelSpec
) -> tuple[str, str] | None:
    groups = build_groups(db, **window(args))
    attempted: set[WorkKey] = set()
    batch = next_batch(db, config, groups, chunk_budget(db, config, spec), spec.chunk_output,
                       limit=spec.chunk_input, count_tokens=estimate_tokens, attempted=attempted)
    if batch is None:
        if attempted:
            raise ValueError("No remaining statement fits the current budget. No prompt was exported.")
        return None
    batch_id, prompt = batch
    out_dir = Path(config["storage"].get("export_dir", "exports"))
    out_dir.mkdir(parents=True, exist_ok=True)
    out_file = out_dir / f"{batch_id}.txt"
    out_file.write_text(prompt, encoding="utf-8")
    copied = not args.no_copy and copy_to_clipboard(prompt)
    print(f"[export] {batch_id} saved to {out_file}" + (" and copied to the clipboard." if copied else "."))
    return batch_id, prompt


def _prompt_input(msg: str) -> str:
    try:
        return input(msg).strip().lower()
    except (KeyboardInterrupt, EOFError):
        print("\nInterrupted cleanly. No unconfirmed changes were applied.")
        sys.exit(0)


def preflight(
    specs: dict[str, ModelSpec], counter: DailyCounter, transcripts: int, chunks: int, retries: int
) -> None:
    need: dict[str, list[int]] = {}
    for step, count in (("transcript", transcripts), ("briefing", chunks)):
        entry = need.setdefault(specs[step].name, [0, 0])
        entry[0] += count
        entry[1] += count * (1 + retries)
    for spec in {s.name: s for s in specs.values()}.values():
        base, worst = need[spec.name]
        left = counter.left(spec)
        print(f"[plan] {spec.name}: {base} request(s), up to {worst} with retries, {left} left today.")
        if base > left:
            raise DailyLimitReached(
                f"{spec.name} needs {base} request(s) and has {left} left today. Nothing was sent. "
                "Use --from-date / --to-date for a smaller run, or another profile."
            )


def extract_pending_transcripts(
    pending: list[dict[str, Any]], config: dict[str, Any], db: WorkspaceDB, client: Any, retries: int
) -> None:
    spec = client.spec
    for n, tr in enumerate(pending, start=1):
        print(f"[auto] Transcript {n}/{len(pending)}: {tr['title']}")
        try:
            extracted = extract_transcript(
                tr, config.get("user", {}), max_tokens=spec.chunk_input - 2000, retries=retries,
                generate=lambda m: client.generate(m, step="transcript").text,
                projects=config.get("projects"), db=db,
            )
        except DailyLimitReached:
            raise
        except TranscriptError as exc:
            print(f"       Left for the next run: {exc}")
            continue
        if not db.save_transcript_extraction(tr["file_id"], extracted, source=tr):
            print("       Transcript changed during extraction; discarded the stale reply.")
            continue
        save_extracted_yaml_file(
            config, file_id=tr["file_id"], title=tr["title"],
            modified_time=tr["modified_time"], extracted_yaml=extracted,
        )


def process_chunk(prompt: str, config: dict[str, Any], db: WorkspaceDB, client: Any, retries: int) -> Report:
    messages = [("user", prompt)]
    reply = ""
    for attempt in range(retries + 1):
        try:
            reply = client.generate(messages, step="briefing", schema=BRIEFING_SCHEMA).text
        except RuntimeError:
            if reply:
                # A paid reply is worth more than its faults.
                try:
                    print_report(apply(db, config, reply, salvage=True))
                except PatchError:
                    pass
            raise
        try:
            return apply(db, config, reply)
        except PatchError as exc:
            print(f"       Reply rejected ({attempt + 1}/{retries + 1}): {str(exc).splitlines()[0]}")
            problem = str(exc)
        # Only the latest reply is kept, so a retry stays within the token budget.
        messages = [
            ("user", prompt),
            ("model", reply or "(empty reply)"),
            ("user", f"Your reply was rejected:\n{problem}\n\nSend the complete corrected JSON object."),
        ]
    print("       Applying the valid part. The rest stays pending for the next run.")
    return apply(db, config, reply, salvage=True)


def review_open(
    config: dict[str, Any], db: WorkspaceDB, client: Any
) -> bool:
    """Apply usable evidence as before; report whether every batch was answered."""
    complete = True
    for prompt, batch in review.build(db, config, estimate_tokens, client.spec.chunk_input):
        reply = client.generate([("user", prompt)], step="briefing", schema=REVIEW_SCHEMA).text
        try:
            # apply deliberately ignores unusable verdicts. A partial response
            # can still have useful effects, but must not retire the hosted retry.
            verdicts = parse_reply(reply).get("verdicts")
            if not isinstance(verdicts, list) or len(verdicts) != len(batch["ids"]) or {
                v["id"] for v in verdicts if isinstance(v, dict) and isinstance(v.get("id"), str)
                and v.get("verdict") in review.VERDICTS
            } != set(batch["ids"]):
                complete = False
            for line in review.apply(db, config, reply, batch):
                print(f"[review] {line}")
        except PatchError as exc:
            complete = False
            print(f"[review] Unusable reply, nothing changed: {exc}")
    return complete


def cmd_auto(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    from core.llm import LLMClient

    specs = load_profile(config, args.profile)
    retries = int(config["llm"].get("max_validation_retries", 2))
    counter = make_counter(config)
    fresh: set[str] = set()
    if args.dry_run:
        if not args.no_sync:
            run_all_syncs(db, config)
    else:
        fresh = prepare(args, config, db)

    brief_client: Any = None
    try:
        pending = [] if args.skip_transcripts else db.get_pending_transcripts(**window(args))
        if args.max_transcripts is not None:
            pending = pending[: args.max_transcripts]
        spec = specs["briefing"]
        planned = plan_chunks(
            build_groups(db, **window(args)), chunk_budget(db, config, spec), spec.chunk_output
        )
        for n, chunk in enumerate(planned, start=1):
            tokens = sum(g.tokens for g in chunk.groups)
            print(f"[plan] Chunk {n}: {len(chunk.groups)} groups, {len(chunk.keys)} items, ~{tokens:,} tokens")
        if args.dry_run:
            print("[auto] Dry run: no tasks, pages or LLM requests.")
            print(f"[plan] {len(pending)} transcript(s), {len(planned)} chunk(s).")
            return

        # New transcripts can add one chunk to the plan.
        preflight(specs, counter, len(pending), len(planned) + 1 + (1 if pending else 0), retries)
        clients = {s.name: LLMClient(s, counter) for s in specs.values()}
        extract_pending_transcripts(pending, config, db, clients[specs["transcript"].name], retries)
        client = clients[spec.name]
        tried: set[WorkKey] = set()
        sent_any = False
        while True:
            groups = build_groups(db, **window(args), exclude=tried)
            batch = next_batch(db, config, groups, chunk_budget(db, config, spec), spec.chunk_output,
                               limit=spec.chunk_input, count_tokens=client.count_tokens, attempted=tried)
            if batch is None:
                break
            batch_id, prompt = batch
            sent_any = True
            print(f"[auto] {batch_id}: {len(get_batch(db, batch_id))} item(s) shown, {len(groups)} group(s) pending")
            try:
                print_report(process_chunk(prompt, config, db, client, retries))
            except PatchError as exc:
                print(f"       Nothing usable in the reply, left for the next run: {exc}")
        # New asks may name PRs and tickets that are already finished.
        for line in sync_structured(db, config, fresh):
            print(f"[sync] {line}")
        if sent_any:
            review_open(config, db, client)
        brief_client = client
    except DailyLimitReached as exc:
        brief_client = None
        print(f"[auto] Stopped: {exc}")
    finally:
        # Whatever was applied, and any source failure, must reach the page.
        if not args.dry_run:
            build_meeting_briefs(db, config, ai_client=brief_client)
            print(f"[page] {render(db, config)}")


def cmd_page(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    prepare(args, config, db)
    build_meeting_briefs(db, config, ai_client=None)
    print(f"[page] {render(db, config)}")


def cmd_list_spaces(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    chat_cfg = config.get("chat", {})
    if args.live:
        from connectors.auth import build_service, get_credentials
        from connectors.chat import list_live_spaces

        creds = get_credentials(config)
        chat_svc = build_service(creds, "chat", "v1")
        spaces = list_live_spaces(chat_svc)
        named = [s for s in spaces if s.get("spaceType") == "SPACE"]
        dms = [s for s in spaces if s.get("spaceType") == "DIRECT_MESSAGE"]
        groups = [s for s in spaces if s.get("spaceType") == "GROUP_CHAT"]

        print(f"\nNamed Spaces from Google Chat API ({len(named)}), copy desired names into config.yaml -> chat.channels:")
        for s in sorted(named, key=lambda x: (x.get("displayName") or "").lower()):
            dname = s.get("displayName") or "(Unnamed)"
            sid = s.get("name", "")
            role = resolve_chat_role(chat_cfg, space_type="SPACE", display_name=dname, space_id=sid)
            tag = f"[{role}]" if role else "[NOT ALLOWED]"
            print(f'  {tag:<15} "{dname}"  ({sid})')
        print(f"\nDirect Messages: {len(dms)} (include_dms={chat_cfg.get('include_dms', True)})")
        print(f"Group Chats:     {len(groups)} (include_group_chats={chat_cfg.get('include_group_chats', True)})")
        return

    rows = db.list_chat_containers()
    if not rows:
        print("[list-spaces] No Chat messages in DB yet. Run with `--live` to query Google Chat API.")
        return

    spaces_rows = [r for r in rows if (r["container"] or "").endswith("(SPACE)")]
    other_rows = [r for r in rows if not (r["container"] or "").endswith("(SPACE)")]

    print(f"\nNamed Spaces in workspace.db ({len(spaces_rows)}), copy desired names into config.yaml -> chat.channels:")
    for r in spaces_rows:
        clean = (r["container"] or "").removesuffix(" (SPACE)").strip()
        role = resolve_chat_role(
            chat_cfg,
            container_label=r["container"] or "",
            space_id=chat_space_id(r["sample_key"]),
        )
        tag = f"[{role}]" if role else "[NOT ALLOWED]"
        print(f'  {tag:<15} {r["msg_count"]:>4} msgs | "{clean}"')

    print(f"\nDMs & Group Chats in workspace.db ({len(other_rows)} conversations, "
          f"{sum(r['msg_count'] for r in other_rows)} msgs total)")
    print("Tip: Run `python app.py list-spaces --live` to also see spaces with 0 recent messages.")


def cmd_close(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    if not args.all_suggested and not args.task_ids:
        print("[close] Specify Task IDs (e.g. `python app.py close T-043 T-044`) or `--all-suggested`.")
        sys.exit(1)

    status = "cancelled" if args.cancel else "completed"
    for line in apply_feedback(db):
        print(f"[feedback] {line}")
    closed, backup = db.close_tasks(
        args.task_ids,
        all_suggested=args.all_suggested,
        status=status,
        outcome=args.outcome,
    )
    print(f"[close] Marked {len(closed)} task(s) as '{status}': {closed}")
    print(f"[close] Backup saved at: {backup}")
    render(db, config)


def cmd_reset_tasks(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    chat_cfg = config.get("chat", {})
    channels = chat_cfg.get("channels") or {}
    allowed_cnt = sum(len(channels.get(r) or []) for r in ("work", "general", "announcement", "info", "learning"))

    print("[reset-tasks] This will:")
    print("  1. Create a full SQLite backup in backups/")
    print("  2. Clear tasks and notes, and rebuild them using your `projects` & `chat.channels` rules")
    print("  3. KEEP all fetched Gmail/Calendar/Chat/GitHub/Jira items AND all already-extracted meeting transcripts")
    print(f"  4. Apply your current chat.channels allowlist ({allowed_cnt} named Space(s) configured + DMs/Groups)")

    if not args.yes:
        ans = _prompt_input("\nProceed with reset-tasks? [y/N] > ")
        if ans not in ("y", "yes"):
            print("[reset-tasks] Cancelled.")
            return

    summary = db.reset_tasks_for_rebuild(
        resolve_chat_role=lambda container, source_key: resolve_chat_role(
            chat_cfg, container_label=container, space_id=chat_space_id(source_key)
        )
    )
    print("\n[reset-tasks] Done!")
    print(yaml.safe_dump(summary, sort_keys=False))
    print("Now rebuild your tasks and briefing with:")
    print("  python app.py auto")


def cmd_daily(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    spec = load_profile(config, args.profile)["briefing"]
    prepare(args, config, db)
    pending = [] if args.skip_transcripts else db.get_pending_transcripts(**window(args))
    for n, tr in enumerate(pending, start=1):
        print(f"\n--- Transcript {n}/{len(pending)} ---")
        _, prompt = _export_single_transcript(
            tr, config, remaining=len(pending) - n, no_copy=args.no_copy
        )
        if not _read_transcript_reply(tr, prompt, config, db):
            break

    while (exported := export_next_chunk(args, config, db, spec)) is not None:
        batch_id, prompt = exported
        while True:
            choice = _prompt_input(
                "  Paste into a new AI chat, copy its JSON reply, then "
                "[Enter] apply | [c] copy again | [q] finish > "
            )
            if choice == "q":
                build_meeting_briefs(db, config, ai_client=None)
                print(f"[page] {render(db, config)}")
                return
            if choice == "c":
                copy_to_clipboard(prompt)
                continue
            try:
                print_report(apply(db, config, read_from_clipboard()))
                break
            except PatchError as exc:
                print(f"\n[daily] Not applied:\n{exc}\n")
    build_meeting_briefs(db, config, ai_client=None)
    print(f"[page] {render(db, config)}")


def _read_transcript_reply(
    tr: dict[str, Any], prompt: str, config: dict[str, Any], db: WorkspaceDB
) -> bool:
    """False when the remaining transcripts should be left for later."""
    while True:
        choice = _prompt_input("  [Enter] save reply | [s] skip doc | [c] copy again | [q] go on > ")
        if choice == "q":
            return False
        if choice == "s":
            db.mark_transcript_skipped(tr["file_id"], reason="Skipped during daily workflow")
            return True
        if choice == "c":
            copy_to_clipboard(prompt)
            continue
        try:
            _, data = parse_extraction(read_from_clipboard(), tr["file_id"])
        except TranscriptError as exc:
            print(f"\n[daily] Not saved:\n{exc}\n")
            continue
        text = dump_extraction(data)
        db.save_transcript_extraction(tr["file_id"], text)
        save_extracted_yaml_file(
            config, file_id=tr["file_id"], title=tr["title"],
            modified_time=tr["modified_time"], extracted_yaml=text,
        )
        return True


def cmd_export(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    prepare(args, config, db)
    if export_next_chunk(args, config, db, load_profile(config, args.profile)["briefing"]) is None:
        print("[export] Nothing new to process.")


def cmd_apply(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    text = Path(args.file).read_text(encoding="utf-8") if args.file else read_from_clipboard()
    if not args.dry_run:
        for line in apply_feedback(db):
            print(f"[feedback] {line}")
    try:
        print_report(apply(db, config, text, salvage=args.salvage, dry_run=args.dry_run))
    except PatchError as exc:
        print(f"[apply] Not applied:\n{exc}")
        sys.exit(1)
    if not args.dry_run:
        build_meeting_briefs(db, config, ai_client=None)
        print(f"[page] {render(db, config)}")


def cmd_export_transcript(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    from_iso = normalize_date_bound(args.from_date, is_end=False)
    to_iso = normalize_date_bound(args.to_date, is_end=True)
    if args.file_id:
        target = db.get_transcript_by_id(args.file_id)
        if not target:
            print(f"[transcript] File ID '{args.file_id}' not found.")
            sys.exit(1)
        remaining = len(db.get_pending_transcripts(from_iso=from_iso, to_iso=to_iso))
    else:
        pending = db.get_pending_transcripts(from_iso=from_iso, to_iso=to_iso)
        if not pending:
            print("[transcript] No pending transcripts.")
            return
        target = pending[0]
        remaining = len(pending) - 1
    _export_single_transcript(target, config, remaining=remaining, no_copy=args.no_copy)


def cmd_apply_transcript(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    raw_text = (
        Path(args.file).read_text(encoding="utf-8") if args.file else read_from_clipboard()
    )
    try:
        file_id, data = parse_extraction(raw_text)
        clean_yaml = dump_extraction(data)
        tr = db.get_transcript_by_id(file_id)
        db.save_transcript_extraction(file_id, clean_yaml)
        if tr:
            save_extracted_yaml_file(
                config, file_id=file_id, title=tr["title"],
                modified_time=tr["modified_time"], extracted_yaml=clean_yaml,
            )
    except (TranscriptError, KeyError) as exc:
        print(f"[transcript] Failed:\n{exc}")
        sys.exit(1)
    print(f"[transcript] Saved extraction for '{file_id}'.")


def cmd_skip_transcript(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    pending = db.get_pending_transcripts()
    if not pending:
        print("[transcript] No pending transcripts to skip.")
        return
    target = (
        next((p for p in pending if p["file_id"] == args.file_id), None)
        if args.file_id else pending[0]
    )
    if not target:
        print(f"[transcript] File ID '{args.file_id}' is not pending.")
        sys.exit(1)
    db.mark_transcript_skipped(target["file_id"], reason="Manually skipped by user")
    print(f"[transcript] Skipped '{target['title']}' ({target['file_id']}).")


def cmd_recheck_transcripts(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    cfg = config.get("drive_transcripts", {})
    excluded = list(cfg.get("exclude_title_keywords") or [])
    min_chars = int(cfg.get("min_substantive_chars", 80))
    pending = db.get_pending_transcripts()
    skipped_cnt = 0
    for tr in pending:
        if is_excluded_title(tr["title"], excluded):
            db.mark_transcript_skipped(tr["file_id"], reason="Matched exclude_title_keywords")
            skipped_cnt += 1
            continue
        status, reason = classify_transcript_quality(
            tr["title"], tr["raw_markdown"], min_substantive_chars=min_chars
        )
        if status == "auto_skipped" and db.auto_skip_transcript(tr, reason):
            skipped_cnt += 1
    print(f"[recheck] Checked {len(pending)}: {skipped_cnt} skipped/excluded, {len(pending) - skipped_cnt} ready.")


def cmd_backfill(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    now = datetime.now(timezone.utc)
    since_dt = now - timedelta(days=args.days)
    print(f"[backfill] Pulling last {args.days} days ({localtime.local_day(since_dt.isoformat())} -> {localtime.today()})...")
    for line in apply_feedback(db):
        print(f"[feedback] {line}")
    for line in sync_structured(db, config, run_all_syncs(db, config, since_dt=since_dt)):
        print(f"[sync] {line}")
    link_transcripts_to_series(db)
    materialize_all_transcript_files(
        db, config.get("storage", {}).get("transcripts_dir", "data/transcripts")
    )
    print("\n[backfill] Fetch complete! Process it with:\n  python app.py auto --no-sync")


def cmd_status(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    print(yaml.safe_dump(db.get_status_summary(), sort_keys=False))
    auto_skipped = db.get_auto_skipped_transcripts(limit=10)
    if auto_skipped:
        print("Recent auto-skipped meeting Docs:")
        for tr in auto_skipped:
            print(f"  - {tr['title']} ({tr['file_id']}) -> {tr['skip_reason']}")


def cmd_undo(args: argparse.Namespace, config: dict[str, Any], db: WorkspaceDB) -> None:
    restored = db.restore_latest_backup()
    if not restored:
        print("[undo] No backups found.")
        return
    print(f"[undo] Restored from: {restored}")
    # Re-rendering discards the page edits, or the next run would apply them again.
    print(f"[page] {render(db, config)}")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Google Workspace Daily Briefing & Task Memory CLI"
    )
    parser.add_argument("--config", default="config.yaml", help="Path to config.yaml")
    sub = parser.add_subparsers(dest="command", required=True)

    p_auto = sub.add_parser("auto", help="Hands-free sync -> LLM extract & briefing -> apply")
    p_auto.add_argument("--no-sync", action="store_true")
    p_auto.add_argument("--profile", default=None, help="Model profile from config.yaml")
    p_auto.add_argument("--skip-transcripts", action="store_true")
    p_auto.add_argument("--max-transcripts", type=int, default=None)
    p_auto.add_argument("--from-date", default=None, help="YYYY-MM-DD")
    p_auto.add_argument("--to-date", default=None, help="YYYY-MM-DD")
    p_auto.add_argument("--dry-run", action="store_true")
    p_auto.set_defaults(func=cmd_auto)

    p_page = sub.add_parser("page", help="Read page edits and rebuild the briefing without AI")
    p_page.add_argument("--no-sync", action="store_true")
    p_page.set_defaults(func=cmd_page)

    p_ls = sub.add_parser("list-spaces", help="List Google Chat Spaces to copy into config.yaml")
    p_ls.add_argument("--live", action="store_true", help="Query Google Chat API live")
    p_ls.set_defaults(func=cmd_list_spaces)

    p_cl = sub.add_parser("close", help="Mark tasks completed or cancelled from CLI")
    p_cl.add_argument("task_ids", nargs="*", help="Task IDs (e.g. T-043 T-044)")
    p_cl.add_argument("--all-suggested", action="store_true", help="Close all suggested_done tasks")
    p_cl.add_argument("--cancel", action="store_true", help="Mark cancelled instead of completed")
    p_cl.add_argument("--outcome", default="Confirmed via CLI")
    p_cl.set_defaults(func=cmd_close)

    p_rs = sub.add_parser(
        "reset-tasks",
        help="Safely rebuild tasks using new projects/channels rules (keeps all fetched data & extracted transcripts)",
    )
    p_rs.add_argument("--yes", action="store_true", help="Skip confirmation prompt")
    p_rs.set_defaults(func=cmd_reset_tasks)

    p_day = sub.add_parser("daily", help="Interactive copy-paste workflow")
    p_day.add_argument("--no-sync", action="store_true")
    p_day.add_argument("--skip-transcripts", action="store_true")
    p_day.add_argument("--no-copy", action="store_true")
    p_day.add_argument("--profile", default=None)
    p_day.add_argument("--from-date", default=None)
    p_day.add_argument("--to-date", default=None)
    p_day.set_defaults(func=cmd_daily)

    p_exp = sub.add_parser("export", help="Export daily prompt bundle")
    p_exp.add_argument("--no-sync", action="store_true")
    p_exp.add_argument("--no-copy", action="store_true")
    p_exp.add_argument("--profile", default=None)
    p_exp.add_argument("--from-date", default=None)
    p_exp.add_argument("--to-date", default=None)
    p_exp.set_defaults(func=cmd_export)

    p_app = sub.add_parser("apply", help="Apply the AI reply from clipboard or file")
    p_app.add_argument("--file", default=None)
    p_app.add_argument("--dry-run", action="store_true")
    p_app.add_argument("--salvage", action="store_true", help="Apply the valid part of a faulty reply")
    p_app.set_defaults(func=cmd_apply)

    p_etr = sub.add_parser("export-transcript", help="Export pending or specific transcript")
    p_etr.add_argument("--file-id", default=None)
    p_etr.add_argument("--from-date", default=None)
    p_etr.add_argument("--to-date", default=None)
    p_etr.add_argument("--no-copy", action="store_true")
    p_etr.set_defaults(func=cmd_export_transcript)

    p_atr = sub.add_parser("apply-transcript", help="Save AI transcript extraction YAML")
    p_atr.add_argument("--file", default=None)
    p_atr.set_defaults(func=cmd_apply_transcript)

    p_str = sub.add_parser("skip-transcript", help="Skip a pending transcript")
    p_str.add_argument("--file-id", default=None)
    p_str.set_defaults(func=cmd_skip_transcript)

    p_rtr = sub.add_parser("recheck-transcripts", help="Auto-skip empty/excluded pending transcripts")
    p_rtr.set_defaults(func=cmd_recheck_transcripts)

    p_bf = sub.add_parser("backfill", help="Pull past N days & save transcript .md files")
    p_bf.add_argument("--days", type=int, default=30)
    p_bf.set_defaults(func=cmd_backfill)

    p_st = sub.add_parser("status", help="Show DB counts, active tasks by project, and skipped Docs")
    p_st.set_defaults(func=cmd_status)

    p_un = sub.add_parser("undo", help="Roll back the last change")
    p_un.set_defaults(func=cmd_undo)

    args = parser.parse_args()
    config = load_config(args.config)
    db = get_db(config)
    try:
        args.func(args, config, db)
    except (ValueError, RuntimeError, FileNotFoundError) as exc:
        print(f"[error] {exc}")
        sys.exit(1)


if __name__ == "__main__":
    main()
