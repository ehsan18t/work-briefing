"""Single-whole-transcript hosted recipe; NOT a transport or a grant.

Read via the trusted workspace connection. A sender must independently rederive the
same messages and authorize the transcript *and* profile/project vocabulary before
any send. Never accept rendered messages from the runner. The exact message digest
binds a particular render, not permission to spend. Existing fixture findings use
another recipe and cannot validate here. No multipart or legacy-prefix adoption.

Application returns inert SQL steps for the caller's ALREADY fenced, strongly
consistent workspace transaction. It must atomically include the verified attempt
receipt or roll back, and reconcile any uncertain acknowledgement before retrying.
No credentials, prompts, model text or validation details belong in logs/receipts.
"""
from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from zoneinfo import ZoneInfo

import yaml

from core.ai_work_units import PART_BYTES, SourceRef, freeze_work
from core.transcripts import LIST_FIELDS, build_transcript_prompt, dump_extraction, extraction_body, parse_extraction
from jobs.ai_client import Accepted, Lease, Part, Receipt, Run, Work
from jobs.hrana import FAIL_UNLESS, Stmt
from jobs.settings import validate as clean_settings

STAGE = "transcript_extraction"
RECIPE = "transcript.extract.legacy-yaml:v1"
MAX_MESSAGE_BYTES = 32 * 1024
_MAX_SETTINGS = 512 * 1024
_MAX_REPLY_BYTES = 32 * 1024
_INVALID = "transcript result is not verified"
_TAB = re.compile(r"^# TAB:[ 	]*(.+)$", re.IGNORECASE)
_SPEAKER = re.compile(r"^(?:\*\*)?([^:*\r\n]+?)(?:\*\*)?:(?:\*\*)?[ 	]+(.+)$")
_PRESENTING = re.compile(r"['’]s Presentation$")
Read = Callable[[str, Sequence], list[dict]]

# A non-null legacy prefix (even an empty/malformed one), previous export, or
# manual edit cannot be converted into permission to redo this file.
_PENDING = """t.status='pending_extraction' AND t.extracted_yaml IS NULL AND t.exported_batch_id IS NULL
  AND NOT EXISTS (SELECT 1 FROM sync_state WHERE key='transcript_parts:' || t.file_id)"""
_SELECT = f"""SELECT t.file_id,t.title,t.modified_time,t.raw_markdown,s.version,s.data_json
  FROM transcripts t JOIN settings s ON s.id=1
  WHERE t.file_id=? AND {_PENDING} AND length(CAST(t.raw_markdown AS BLOB)) BETWEEN 1 AND ?
   AND length(CAST(t.title AS BLOB)) BETWEEN 1 AND 2048
   AND length(CAST(t.modified_time AS BLOB)) BETWEEN 1 AND 128
   AND length(CAST(s.data_json AS BLOB)) BETWEEN 1 AND ?"""


def _label(x, limit=512):
    return type(x) is str and bool(x.strip()) and len(x) <= limit and len(x.encode("utf-16-le")) <= limit * 2


def _quote_line(line: str) -> tuple[str, str] | None:
    found = _SPEAKER.fullmatch(line.strip())
    if found is None:
        return None
    name, words = found.groups()
    name = _PRESENTING.sub("", name.strip())
    if not any(c.isalnum() for c in name) or not any(c.isalnum() for c in words):
        return None
    return name, words


def _spoken_turns(body: str) -> tuple[tuple[str, str], ...]:
    lines = body.splitlines()
    tabs = [(i, m[1].strip().casefold()) for i, line in enumerate(lines) if (m := _TAB.fullmatch(line))]
    if tabs:
        spoken = [i for i, (_, name) in enumerate(tabs) if name == "transcript"]
        if len(spoken) != 1:
            return ()
        index = spoken[0]
        stop = tabs[index + 1][0] if index + 1 < len(tabs) else len(lines)
        lines = lines[tabs[index][0] + 1:stop]
    return tuple(turn for line in lines if (turn := _quote_line(line)) is not None)


def _grounded(quote: str, turns: tuple[tuple[str, str], ...]) -> bool:
    # Supported v1 quotes are a single “Speaker: excerpt” line. The speaker
    # must match the actual turn; match only verbatim words, not punctuation-
    # normalized paraphrases, cross-turn text, or within-word substrings.
    found = _quote_line(quote) if len(quote.splitlines()) == 1 else None
    if found is None:
        return False
    speaker, words = found
    for name, spoken in turns:
        if name != speaker:
            continue
        for m in re.finditer(re.escape(words), spoken):
            lo, hi = m.span()
            if (not lo or not (spoken[lo - 1].isalnum() and words[0].isalnum())) and (
                    hi == len(spoken) or not (words[-1].isalnum() and spoken[hi].isalnum())):
                return True
    return False


def _bounded_yaml(raw: str, file_id: str, source: str) -> str:
    if type(raw) is not str or not 0 < len(raw) <= _MAX_REPLY_BYTES or len(raw.encode()) > _MAX_REPLY_BYTES:
        raise ValueError(_INVALID)
    # Scan the exact same fenced block as the engine before giving it to its
    # SafeLoader. The hosted wire format is plain, bounded YAML, without aliases.
    body = extraction_body(raw)
    depth = 0
    for i, event in enumerate(yaml.parse(body, Loader=yaml.SafeLoader)):
        if i >= 4096 or getattr(event, "anchor", None) is not None or getattr(event, "tag", None) is not None:
            raise ValueError(_INVALID)
        if isinstance(event, yaml.events.CollectionStartEvent):
            depth += 1
        elif isinstance(event, yaml.events.CollectionEndEvent):
            depth -= 1
        if depth > 8:
            raise ValueError(_INVALID)
    # SafeLoader normally keeps the last duplicate. Check the bounded node
    # tree first so an ambiguous field can never retire a hosted transcript.
    nodes = [yaml.compose(body, Loader=yaml.SafeLoader)]
    while nodes:
        node = nodes.pop()
        if isinstance(node, yaml.nodes.MappingNode):
            names = set()
            for key, value in node.value:
                if (not isinstance(key, yaml.nodes.ScalarNode)
                        or key.tag != "tag:yaml.org,2002:str" or key.value in names):
                    raise ValueError(_INVALID)
                names.add(key.value)
                nodes.append(value)
        elif isinstance(node, yaml.nodes.SequenceNode):
            nodes.extend(node.value)
    _, data = parse_extraction(raw, file_id)
    if data["file_id"] != file_id or data.keys() - {"file_id", "summary", "meeting_date", "meeting_title", *LIST_FIELDS}:
        raise ValueError(_INVALID)
    for group, key in (("my_action_items", "task"), ("waiting_on_others", "item")):
        if any(entry.keys() - {key, "requester", "owner", "due", "quote"} for entry in data[group]):
            raise ValueError(_INVALID)
    if data["my_action_items"] or any("quote" in entry for entry in data["waiting_on_others"]):
        turns = _spoken_turns(source)
        if (any(not _grounded(entry.get("quote", ""), turns) for entry in data["my_action_items"])
                or any(not _grounded(entry["quote"], turns) for entry in data["waiting_on_others"] if "quote" in entry)):
            raise ValueError(_INVALID)
    text = dump_extraction(data)
    if len(text.encode()) > _MAX_REPLY_BYTES:
        raise ValueError(_INVALID)
    return text


@dataclass(frozen=True, slots=True)
class HostedTranscriptRenderProof:
    """Only construct from INDEPENDENTLY verified Worker attempt evidence, never a runner assertion.
    The pinned manifest includes the source identity/revision. The digest covers exact file title,
    date, profile, project vocabulary and source bytes. Pin the committed settings revision as well.
    The envelope verifier must authenticate the response bytes and bind them to this receipt.
    """
    receipt: Receipt
    recipe: str
    message_sha256: str
    settings_version: int
    reply_sha256: str


@dataclass(frozen=True, slots=True, repr=False)
class TranscriptUnit:
    workspace: str
    work: Work
    message_sha256: str
    _prompt: str = field(repr=False)
    _title: str = field(repr=False)
    _body: str = field(repr=False)
    _settings: str = field(repr=False)
    _version: int

    def messages(self):
        """Private prompt for parity checks/authoritative render, never a runner RPC argument."""
        return [{"role": "user", "content": self._prompt}]

    def _bound(self, proof: HostedTranscriptRenderProof, receipt: Receipt) -> bool:
        def valid(r):
            return (type(r) is Receipt and type(r.run) is Run and r.run.workspace_id == self.workspace
                    and _label(r.run.app_run_id) and _label(r.attempt_id, 2048)
                    and type(r.claim_generation) is int and 0 < r.claim_generation < 2**63
                    and type(r.work) is Work and r.work.valid() and r.work == self.work)
        return (type(proof) is HostedTranscriptRenderProof and valid(proof.receipt) and valid(receipt)
                and proof.receipt == receipt and proof.recipe == RECIPE and proof.message_sha256 == self.message_sha256
                and type(proof.settings_version) is int and proof.settings_version == self._version)

    def validate_accepted(self, response: Accepted, proof: HostedTranscriptRenderProof) -> tuple[dict, list[str]]:
        try:
            if type(response) is not Accepted or not self._bound(proof, response.receipt):
                raise ValueError(_INVALID)
            evidence = response.evidence
            if (type(evidence) is not tuple or len(evidence) != 1 or type(evidence[0]) is not tuple
                    or len(evidence[0]) != 2 or type(evidence[0][1]) is not Part or not evidence[0][1].valid()
                    or evidence != (("s1", self.work.primary),) or type(response.reply) is not str
                    or len(response.reply) > _MAX_REPLY_BYTES
                    or hashlib.sha256(response.reply.encode()).hexdigest() != proof.reply_sha256):
                raise ValueError(_INVALID)
            return {"yaml": _bounded_yaml(response.reply, self.work.primary.source_id, self._body)}, []
        except (ValueError, TypeError, yaml.YAMLError, RecursionError, OverflowError):
            return {}, [_INVALID]

    def effect_steps(self, lease: Lease, response: Accepted, proof: HostedTranscriptRenderProof, *, mode: str) -> list[Stmt]:
        """Not a standalone write. Caller must include a unique receipt in the SAME transaction."""
        try:
            if not (type(lease) is Lease and type(lease.run) is Run and lease.run.workspace_id == self.workspace
                    and _label(lease.run.app_run_id) and type(lease.claim_generation) is int
                    and 0 < lease.claim_generation < 2**63 and type(lease.expires_at_ms) is int
                    and 0 < lease.expires_at_ms < 2**63 and mode in ("transcripts_only", "full")
                    and type(response) is Accepted and type(response.receipt) is Receipt
                    and response.receipt.run == lease.run and response.receipt.claim_generation == lease.claim_generation):
                raise ValueError(_INVALID)
            # Never trust canonical YAML or a successful check supplied by the caller.
            patch, errors = self.validate_accepted(response, proof)
            if errors:
                raise ValueError(_INVALID)
            text = patch["yaml"]
        except (ValueError, TypeError, yaml.YAMLError, RecursionError, OverflowError):
            raise ValueError(_INVALID) from None
        p = self.work.primary
        # Timestamp sampled in the workspace DB, not a cached runner clock; only
        # a short, still-active lease is valid at application. Also require exact
        # current profile/project settings, title and bytes (not just a file ID).
        sql = f"""UPDATE transcripts AS t SET extracted_yaml=?,status='extracted',skip_reason='',
                     exported_batch_id=NULL,updated_at=strftime('%Y-%m-%dT%H:%M:%S+00:00','now')
                  WHERE t.file_id=? AND t.title=? AND t.modified_time=? AND t.raw_markdown=? AND {_PENDING}
                  AND EXISTS (SELECT 1 FROM settings WHERE id=1 AND version=? AND data_json=?)
                  AND EXISTS (SELECT 1 FROM runs WHERE id=? AND state='running' AND claim_gen=? AND ai_mode=?)
                  AND (? - CAST((julianday('now') - 2440587.5)*86400000 AS INTEGER)) BETWEEN 1 AND 300000"""
        args = (text, p.source_id, self._title, p.source_revision, self._body, self._version, self._settings,
                lease.run.app_run_id, lease.claim_generation, mode, lease.expires_at_ms)
        return [(sql, args), (FAIL_UNLESS.format(cond="changes()=1"), ())]


def prepare_transcript(read: Read, workspace: str, file_id: str) -> TranscriptUnit | None:
    """Use one original committed workspace read (never runner-supplied text/settings).
    No row, ambiguous/unsupported input, or failed read leaves the work pending.
    """
    try:
        if not _label(workspace) or not _label(file_id):
            return None
        rows = read(_SELECT, (file_id, PART_BYTES, _MAX_SETTINGS))
        if len(rows) != 1:
            return None
        t = rows[0]
        body, title, revision, settings, version = (t[k] for k in ("raw_markdown", "title", "modified_time",
                                                                    "data_json", "version"))
        if (t["file_id"] != file_id or not _label(title, 2048) or not _label(revision, 128)
                or type(body) is not str or not body.strip() or len(body.encode()) > PART_BYTES
                or type(version) is not int or not 0 < version < 2**63 or type(settings) is not str
                or not len(settings.encode()) <= _MAX_SETTINGS):
            return None
        typed_settings = json.loads(settings)
        if not isinstance(typed_settings, dict):
            return None
        s = clean_settings(typed_settings, drop_unknown=True)
        m = freeze_work(SourceRef(workspace, "transcript", file_id, revision), RECIPE, body)
        u, = m.units
        work = Work(STAGE, Part("transcript", file_id, revision, m.plan_id, u.unit_id, u.ordinal, u.start_byte, u.end_byte))
        prompt = build_transcript_prompt(t, s["user"], body, s["projects"], zone=ZoneInfo(s["user"]["timezone"]))
        wire = json.dumps([{"role": "user", "content": prompt}], ensure_ascii=False, separators=(",", ":")).encode()
        if len(wire) > MAX_MESSAGE_BYTES or not work.valid():
            return None
        return TranscriptUnit(workspace, work, hashlib.sha256(wire).hexdigest(), prompt, title, body, settings, version)
    except Exception:
        return None  # Config, stored content or a transport exception can contain private data.
