"""Discover ready pull requests and review their GitHub changes without a checkout."""

import argparse
import asyncio
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import time
from urllib.parse import quote

from pr_agent import assess
import review


MARKER = "<!-- software-factory-review:v1 "
CHANNELS = os.getenv("SOFTWARE_FACTORY_PR_BRANCHES", review.BRANCH).split(",")
ROOT = review.STATE_DIRECTORY / "pull-requests" / review.REPO


def api(path):
    return review.api(f"repos/{review.REPO}/{path}")


def pages(path):
    separator = "&" if "?" in path else "?"
    for page in range(1, 1001):
        rows = api(f"{path}{separator}per_page=100&page={page}")
        if not isinstance(rows, list):
            raise ValueError("Expected GitHub list")
        yield from rows
        if len(rows) < 100:
            return
    raise ValueError("GitHub pagination limit reached")


def identity(pr):
    base, head = pr["base"], pr["head"]
    if (pr["state"] != "open" or pr["draft"] is not False or pr.get("mergeable") is False
            or base["ref"] not in CHANNELS or not all(
                (side["repo"] or {}).get("full_name") == review.REPO and review.SHA.fullmatch(side["sha"])
                for side in (head, base))):
        return None
    return {"repository": review.REPO, "pull": pr["number"], "branch": base["ref"],
            "base": base["sha"], "head": head["sha"]}


def current(target):
    pr = api(f"pulls/{target['pull']}")
    if identity(pr) != target:
        raise RuntimeError("PR changed during review")
    return pr


def source(path, sha):
    if path != "." and (any(p in ("", ".", "..") for p in path.split("/")) or "\\" in path
                        or not path.isprintable()):
        raise ValueError("Invalid source path")
    name = "" if path == "." else "/" + quote(path, safe="/")
    data = api(f"contents{name}?ref={sha}")
    if isinstance(data, list):
        return "\n".join(row["name"] for row in data)
    if data["type"] != "file" or data["encoding"] != "base64":
        raise ValueError("Expected text source")
    return review.CREDENTIAL.sub("[redacted]", base64.b64decode(data["content"]).decode())


def changed_lines(patch):
    old = new = None
    for row in patch.split("\n"):
        match = re.match(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", row)
        if match:
            old, new = map(int, match.groups())
        elif row.startswith("-"):
            yield "base", old
            old += 1
        elif row.startswith("+"):
            yield "head", new
            new += 1
        elif row.startswith(" "):
            old += 1
            new += 1


def changes(pr):
    rows = list(pages(f"pulls/{pr['number']}/files"))
    if (not rows or len(rows) != pr["changed_files"] or len({r["filename"] for r in rows}) != len(rows)
            or any(sum(r[k] for r in rows) != pr[k] for k in ("additions", "deletions"))):
        raise ValueError("Incomplete PR file list")
    batch, size = [], 0
    for row in rows:
        patch = row.get("patch") or ""
        counts = {"head": 0, "base": 0}
        for side, _ in changed_lines(patch):
            counts[side] += 1
        if counts != {"head": row["additions"], "base": row["deletions"]}:
            raise ValueError("Missing or truncated GitHub patch")
        item = {"path": row["filename"], "previous": row.get("previous_filename"),
                "status": row["status"], "patch": review.CREDENTIAL.sub("[redacted]", patch)}
        if not patch:
            item["evidence"] = "No text delta. Inspect rename, mode or binary metadata."
            item["blob"] = row.get("sha")
        length = len(json.dumps(item, ensure_ascii=False).encode())
        if length > 320000:
            raise ValueError("Single patch exceeds context budget")
        if batch and size + length > 220000:
            yield batch
            batch, size = [], 0
        batch.append(item)
        size += length
    yield batch


def validate(result, batch):
    if result["complete"] is not True or not isinstance(result["findings"], list):
        raise ValueError("Incomplete assessment")
    patches = {row["path"]: row["patch"] for row in batch}
    for issue in result["findings"]:
        text = issue["description"]
        if (issue["severity"] not in ("P0", "P1", "P2") or type(issue["line"]) is not int
                or (issue["side"], issue["line"]) not in changed_lines(patches[issue["path"]])
                or not 5 <= len(text.strip()) <= 1200 or not text.isprintable()
                or review.CREDENTIAL.search(text) or review.UNSAFE_OUTPUT.search(text)):
            raise ValueError("Invalid review finding")
    return result["findings"]


def review_pull(target, directory):
    pr = current(target)
    merge = api(f"compare/{target['base']}...{target['head']}?per_page=1")["merge_base_commit"]["sha"]
    if not review.SHA.fullmatch(merge):
        raise ValueError("Invalid merge base")
    batches = list(changes(pr))
    current(target)
    policy = os.getenv("SOFTWARE_FACTORY_PR_POLICY")
    guidelines = source(policy, target["base"]) if policy else ""
    revisions = {"head": target["head"], "base": merge}
    findings = []
    for index, batch in enumerate(batches):
        print(f"PR #{pr['number']} {target['head']} batch {index + 1}/{len(batches)}", flush=True)
        payload = {"target": target, "mergeBase": merge, "guidelines": guidelines, "changes": batch}
        digest = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        cache = directory / f"{digest}.json"
        if cache.exists():
            findings.extend(validate(json.loads(cache.read_text()), batch))
            continue
        files = {}

        def read(path, revision, start):
            if revision not in revisions or type(start) is not int or start < 1:
                raise ValueError("Invalid source request")
            key = (path, revision)
            if key not in files:
                if len(files) >= 60:
                    raise ValueError("Source budget exhausted")
                files[key] = source(path, revisions[revision]).split("\n")
            return "\n".join(f"{n}: {line}" for n, line in enumerate(
                files[key][start - 1:start + 249], start))[:30000]

        # Include surrounding source even when the patch looks self-contained.
        first = next((r for r in batch if r["patch"]), None)
        if first:
            lines = list(changed_lines(first["patch"]))
            side, line = next((row for row in lines if row[0] == "head"), lines[0])
            path = (first["previous"] if side == "base" else None) or first["path"]
            payload["context"] = {"path": path, "revision": side, "text": read(path, side, max(1, line - 50))}
        result = asyncio.run(assess(payload, read))
        findings.extend(validate(result, batch))
        review.save(cache, result)
    current(target)
    paths = {r["path"]: r["previous"] or r["path"] for batch in batches for r in batch}
    lines = [f"### Software Factory · {'需要修改' if findings else '审查通过'}",
             f"审查提交 `{target['head']}`，共 {pr['changed_files']} 个文件。"]
    for issue in findings:
        path = issue["path"] if issue["side"] == "head" else paths[issue["path"]]
        url = f"{review.BASE}/blob/{revisions[issue['side']]}/{quote(path)}#L{issue['line']}"
        text = issue["description"].translate(str.maketrans("@<>[]", "＠＜＞［］"))
        lines.append(f"- **{issue['severity']}** [查看代码]({url}) {text}")
    return "\n\n".join(lines), bool(findings)


def signed(target, text, blocked, key):
    from cryptography.hazmat.primitives.serialization import load_pem_private_key
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    signer = load_pem_private_key(key.read_bytes(), password=None)
    if not isinstance(signer, Ed25519PrivateKey):
        raise ValueError("Expected an Ed25519 signing key")
    state = json.dumps({**target, "blocked": blocked}, separators=(",", ":"))
    signature = base64.b64encode(signer.sign(f"{state}\n{text}".encode())).decode()
    return f"{MARKER}{state} {signature} -->\n{text}"


def process(target, directory, publish):
    directory.mkdir(parents=True, exist_ok=True)
    receipt = directory / "receipt.json"
    if receipt.exists():
        return
    pending = directory / "posting"
    if publish and pending.exists():
        # Reconcile the exact attempted write even if the base moved since then.
        attempt = json.loads(pending.read_text())
        body, blocked = attempt["body"], attempt["blocked"]
    else:
        text, blocked = review_pull(target, directory)
        if not publish:
            print(f"Preview: blocked={blocked}")
            return
        body = signed(target, text, blocked, Path(os.environ["SOFTWARE_FACTORY_PR_KEY"]))
        if len(body.encode()) > 65000:
            raise ValueError("Review exceeds GitHub comment budget")
    path = f"issues/{target['pull']}/comments"
    login = os.environ["SOFTWARE_FACTORY_GITHUB_LOGIN"]

    def matches(comment):
        return (comment["user"]["login"] == login and comment["body"].replace("\r\n", "\n") == body)

    previous = next((c for c in pages(path) if matches(c)), None)
    current(target)
    if not previous:
        if pending.exists():
            raise RuntimeError("Unconfirmed comment write. Reconcile before retrying")
        if review.api("user")["login"] != login:
            raise RuntimeError("Unexpected GitHub account")
        review.save(pending, {"body": body, "blocked": blocked})
        posted = json.loads(review.gh("api", "--hostname", "github.com", "--method", "POST",
                                      f"repos/{review.REPO}/{path}", "-f", f"body={body}"))
        previous = api(f"issues/comments/{posted['id']}")
        if not matches(previous):
            raise RuntimeError("Published review does not match")
    review.save(receipt, {**target, "blocked": blocked, "url": previous["html_url"]})
    pending.unlink(missing_ok=True)
    print(previous["html_url"], "blocked" if blocked else "clean", flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pr", type=int)
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    if not review.SLUG.fullmatch(review.REPO) or (args.pr is not None and args.pr <= 0):
        parser.error("Invalid repository or pull request")
    ROOT.mkdir(parents=True, exist_ok=True)
    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        pulls = [api(f"pulls/{args.pr}")] if args.pr else list(pages("pulls?state=open&sort=updated&direction=desc"))
        errors = 0
        for pr in pulls:
            target = identity(pr)
            if not target:
                if args.pr:
                    raise ValueError("Ineligible PR")
                continue
            base = "alpha" if target["branch"] == "alpha" else hashlib.sha256(
                (target["branch"] + ":" + target["base"]).encode()).hexdigest()
            directory = ROOT / str(pr["number"]) / base / target["head"]
            retry = directory / "retry.json"
            if retry.exists() and not args.pr and json.loads(retry.read_text())["after"] > time.time():
                continue
            try:
                process(target, directory, args.publish)
                retry.unlink(missing_ok=True)
            except Exception as error:
                if args.pr:
                    raise
                errors += 1
                delay = min(3600, 2 * json.loads(retry.read_text())["delay"]) if retry.exists() else 120
                review.save(retry, {"delay": delay, "after": time.time() + delay})
                reason = str(error)[:160] if type(error) in (RuntimeError, ValueError) else type(error).__name__
                print(f"PR #{pr['number']} failed: {reason}", flush=True)
        return int(errors > 0)


if __name__ == "__main__":
    raise SystemExit(main())
