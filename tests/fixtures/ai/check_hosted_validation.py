"""Offline semantic golden check: PYTHONPATH=. python tests/fixtures/ai/check_hosted_validation.py."""
import json
import re
import subprocess
from pathlib import Path

import yaml

from hosted_validation_alnum import encode_alnum_ranges

from core.transcripts import TranscriptError
from jobs.hosted_transcript import _bounded_yaml


if __name__ == "__main__":
    fixture = json.loads(Path(__file__).with_name("hosted_transcript_validation.json").read_text())
    source = Path("worker/src/ai_transcript_validate.ts").read_text()
    block = re.search(r"const ALNUM_DATA = \[([^\]]+)\]", source, re.S)
    if not block or " ".join(re.findall(r'"([^"]+)"', block[1])) != encode_alnum_ranges():
        raise ValueError("Worker alphanumeric table differs from Python V3")
    # Re-read the actual TypeScript effect with the actual legacy YAML engine;
    # JSON.parse alone cannot detect different Unicode or quoting semantics.
    node = """
      import { validateHostedTranscript } from './worker/src/ai_transcript_validate.ts';
      const data = JSON.parse(await new Response(process.stdin).text());
      const out = await Promise.all(data.cases.map(({reply, body}) =>
        validateHostedTranscript({sourceId:data.sourceId,body,reply})));
      console.log(JSON.stringify(out));
    """
    worker = subprocess.run(["node", "--input-type=module", "-e", node], input=json.dumps(fixture),
                            text=True, capture_output=True, check=True, timeout=30)
    effects = json.loads(worker.stdout)
    for case, effect in zip(fixture["cases"], effects, strict=True):
        try:
            result = yaml.safe_load(_bounded_yaml(case["reply"], fixture["sourceId"], case["body"]))
            # Encode PyYAML's unquoted date objects as interoperable ISO day strings.
            result = json.loads(json.dumps(result, default=lambda date: date.isoformat()))
        except (TranscriptError, ValueError, TypeError, yaml.YAMLError, OverflowError):
            result = None
        returned = None if effect is None else yaml.safe_load(
            _bounded_yaml(effect, fixture["sourceId"], case["body"]))
        if returned != result or result != case["expected"]:
            raise ValueError(f"golden differs from Python V3: {case['name']}")
    print(f"verified {len(fixture['cases'])} synthetic cases against Python V3")
