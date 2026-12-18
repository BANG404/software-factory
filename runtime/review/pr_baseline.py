"""Recover only a signed, published decision for the same PR and review policy."""

import base64
import hashlib
import json
import os
from pathlib import Path

import review


MARKER = "<!-- software-factory-review:v1 "


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def key():
    from cryptography.hazmat.primitives.serialization import load_pem_private_key
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    signer = load_pem_private_key(Path(os.environ["SOFTWARE_FACTORY_PR_KEY"]).read_bytes(), password=None)
    if not isinstance(signer, Ed25519PrivateKey):
        raise ValueError("Expected an Ed25519 signing key")
    return signer


def previous_review(directory, target, merge, policy):
    # Each PR and promotion base has its own directory. Only successful read-back
    # creates a receipt, never a preview, intermediate batch or pending POST.
    files = directory.parent.glob("*/receipt.json")
    latest = max(files, key=lambda f: f.stat().st_mtime_ns, default=None)
    if not latest or latest.parent == directory:
        return None
    try:
        receipt = json.loads(latest.read_text())
        context = receipt["context"]
        if (any(receipt[k] != target[k] for k in ("repository", "pull", "branch"))
                or receipt["head"] != latest.parent.name or not review.SHA.fullmatch(receipt["head"])
                or context["mergeBase"] != merge or context["policy"] != policy
                or receipt["blocked"] is not bool(context["findings"])):
            return None
        # Ed25519 signatures are deterministic. Reconstruct the exact signed
        # comment, including the digest of this private context.
        original = {k: receipt[k] for k in ("repository", "pull", "branch", "base", "head")}
        text = receipt["body"].partition("\n")[2]
        if receipt["body"] != signed(original, text, receipt["blocked"], context):
            return None
        return {"head": receipt["head"], "summary": context["summary"], "findings": context["findings"]}
    except (KeyError, ValueError, TypeError, OSError):
        return None


def signed(target, text, blocked, context):
    state = json.dumps({**target, "blocked": blocked, "context": digest(context)}, separators=(",", ":"))
    signature = base64.b64encode(key().sign(f"{state}\n{text}".encode())).decode()
    return f"{MARKER}{state} {signature} -->\n{text}"
