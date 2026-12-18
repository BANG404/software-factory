"""Discover ready pull requests and review their GitHub changes without a checkout."""

import argparse
import asyncio
import base64
import difflib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import time
from urllib.parse import quote

import pr_ci
from pr_agent import assess
from pr_patch import changed_lines
from pr_baseline import MARKER, digest, previous_review, signed
from pr_queue import dispatch
import review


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
    # Dependabot PRs are managed by repository administrators, including
    # existing retries and explicit --pr requests. Branch names are untrusted.
    author = pr.get("user") or {}
    if author.get("id") == 49699333 or author.get("login") == "dependabot[bot]":
        return None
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


def contents(path, sha):
    if path != "." and (any(p in ("", ".", "..") for p in path.split("/")) or "\\" in path
                        or not path.isprintable()):
        raise ValueError("Invalid source path")
    name = "" if path == "." else "/" + quote(path, safe="/")
    return api(f"contents{name}?ref={sha}")


def source(path, sha):
    data = contents(path, sha)
    if isinstance(data, list):
        return "\n".join(row["name"] for row in data)
    if data["type"] != "file" or data["encoding"] != "base64":
        raise ValueError("Expected text source")
    return review.CREDENTIAL.sub("[redacted]", base64.b64decode(data["content"]).decode())


def patch_counts(patch):
    counts = {"head": 0, "base": 0}
    for side, _ in changed_lines(patch):
        counts[side] += 1
    return counts


def revision_lines(path, sha, expected=None):
    # Reconstruct from verified bytes, before redaction changes line identity.
    data = contents(path, sha)
    if (not isinstance(data, dict) or data.get("type") != "file" or data.get("encoding") != "base64"
            or data.get("path") != path or not 0 <= data.get("size", -1) <= 1024 * 1024):
        raise ValueError("Expected bounded revision file")
    raw = base64.b64decode(data["content"].replace("\n", ""), validate=True)
    blob = hashlib.sha1(f"blob {len(raw)}\0".encode() + raw, usedforsecurity=False).hexdigest()
    if (blob != data.get("sha") or (expected and blob != expected)
            or len(raw) != data["size"] or b"\0" in raw):
        raise ValueError("Invalid revision file")
    # Git line numbers are LF-based, including the last unterminated line.
    text = raw.decode()
    lines = text.split("\n")
    if len(lines) > 100001:
        raise ValueError("Revision file exceeds line budget")
    return [line + "\n" for line in lines[:-1]] + ([lines[-1]] if lines[-1] else [])


def restore_patch(row, base, head):
    # GitHub can omit an entire text patch even on a complete files page.
    # Only repair a full review, never trust a mutable branch or a guessed base.
    status = row["status"]
    if (status not in {"added", "modified", "removed", "renamed"}
            or not all(review.SHA.fullmatch(value or "") for value in (base, head, row.get("sha")))):
        raise ValueError("Missing or truncated GitHub patch")
    path = row["filename"]
    old_path = row["previous_filename"] if status == "renamed" else path
    before = [] if status == "added" else revision_lines(old_path, base, row["sha"] if status == "removed" else None)
    after = [] if status == "removed" else revision_lines(path, head, row["sha"])
    lines = difflib.unified_diff(before, after, n=3)
    next(lines, None)
    next(lines, None)
    return "".join(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n"
                   for line in lines).removesuffix("\n")


def changes(pr, merge=None):
    rows = list(pages(f"pulls/{pr['number']}/files"))
    if (not rows or len(rows) != pr["changed_files"] or len({r["filename"] for r in rows}) != len(rows)
            or any(sum(r[k] for r in rows) != pr[k] for k in ("additions", "deletions"))):
        raise ValueError("Incomplete PR file list")
    yield from split_batches(rows, merge, pr["head"]["sha"])


def split_batches(rows, base=None, head=None):
    batch, size = [], 0
    for row in rows:
        patch = row.get("patch") or ""
        expected = {"head": row["additions"], "base": row["deletions"]}
        if patch_counts(patch) != expected:
            patch = restore_patch(row, base, head)
            if patch_counts(patch) != expected:
                raise ValueError("Reconstructed patch disagrees with GitHub totals")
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
    if (result["complete"] is not True or not isinstance(result["findings"], list)
            or ("summary" in result and (not 1 <= len(result["summary"].strip()) <= 3000
                                         or review.CREDENTIAL.search(result["summary"])))):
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


def source_reader(revisions):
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

    return read


def incremental(previous, target):
    if not previous:
        return None
    old = previous["head"]
    try:
        comparison = api(f"compare/{old}...{target['head']}?per_page=1")
    except RuntimeError:
        # The old commit can become unavailable after a force push.
        return None
    rows = comparison.get("files")
    # GitHub returns at most 300 files, only on the first page. A list at
    # the cap is ambiguous. A force push may also change the comparison base.
    if (comparison.get("status") != "ahead" or comparison.get("merge_base_commit", {}).get("sha") != old
            or comparison.get("base_commit", {}).get("sha") != old or not rows or len(rows) >= 300
            or len({row["filename"] for row in rows}) != len(rows)):
        return None
    try:
        return list(split_batches(rows))
    except ValueError:
        return None


def carry_forward(previous, result, patches):
    if not previous:
        return []
    earlier = previous["findings"]
    fixed = set()
    for fix in result.get("resolved", []):
        index = fix["index"]
        if (type(index) is not int or not 0 <= index < len(earlier) or index in fixed
                or len(fix["reason"].strip()) < 5 or type(fix["line"]) is not int
                or (fix["side"], fix["line"]) not in changed_lines(patches[fix["path"]])):
            raise ValueError("Unsubstantiated resolution")
        fixed.add(index)
    return [finding for index, finding in enumerate(earlier) if index not in fixed]


def legacy_summary(batch):
    # Previously completed reviews stored findings only. Give synthesis a
    # bounded sample of changed lines across the batch in addition to paths.
    sample = []
    budget = max(32, 8000 // len(batch))
    for row in batch:
        lines = (line for line in row["patch"].split("\n") if line.startswith(("+", "-")))
        sample.append(" ".join(lines)[:budget])
    return "Patch excerpts in path order:\n" + "\n".join(sample)[:10000]


def review_pull(target, directory):
    pr = current(target)
    merge = api(f"compare/{target['base']}...{target['head']}?per_page=1")["merge_base_commit"]["sha"]
    if not review.SHA.fullmatch(merge):
        raise ValueError("Invalid merge base")
    policy = os.getenv("SOFTWARE_FACTORY_PR_POLICY")
    guidelines = source(policy, target["base"]) if policy else ""
    previous = previous_review(directory, target, merge, digest(guidelines))
    batches = incremental(previous, target)
    if not batches:
        previous = None
        batches = list(changes(pr, merge))
    start = previous["head"] if previous else merge
    revisions = {"head": target["head"], "base": start, "mergeBase": merge}
    common = {"target": target, "mergeBase": merge, "guidelines": guidelines}
    if previous:
        common.update(diffBase=start, earlierSummary=previous["summary"])
    all_rows = [row for batch in batches for row in batch]
    patches = {row["path"]: row["patch"] for row in all_rows}
    reports, findings = [], []
    current(target)
    index = 0
    while index < len(batches):
        batch = batches[index]
        payload = {**common, "changes": batch}
        if previous and len(batches) == 1:
            payload["previous"] = previous
        cache = directory / f"{digest(payload)}.json"
        print(f"PR #{pr['number']} {target['head']} from {start} batch {index + 1}/{len(batches)}"
              + (" cached" if cache.exists() else ""), flush=True)
        # Only an explicit insufficient-evidence response without findings
        # may subdivide a large batch. Never discard a partial finding or
        # split an incremental reconciliation into independent decisions.
        split = cache.with_suffix(".split")
        can_split = ("previous" not in payload and len(batch) > 1
                     and len(json.dumps(batch, ensure_ascii=False).encode()) > 100000)
        if cache.exists():
            result = json.loads(cache.read_text())
            validate(result, batch)
        elif can_split and split.exists():
            # Derive both parts from the verified rows, never from stored input.
            middle = len(batch) // 2
            batches[index:index + 1] = [batch[:middle], batch[middle:]]
            continue
        else:
            if index:
                current(target)
            read = source_reader(revisions)
            first = next((r for r in batch if r["patch"]), None)
            if first:
                lines = list(changed_lines(first["patch"]))
                side, line = next((row for row in lines if row[0] == "head"), lines[0])
                path = (first["previous"] if side == "base" else None) or first["path"]
                payload["context"] = {"path": path, "revision": side, "text": read(path, side, max(1, line - 50))}
            result = asyncio.run(assess(payload, read))
            if (can_split and result.get("complete") is False and result.get("findings") == []
                    and not result.get("resolved")):
                current(target)
                review.save(split, {"parts": 2})
                continue
            validate(result, batch)
            if not result.get("summary"):
                raise ValueError("Missing batch summary")
            if "previous" in payload:
                carry_forward(previous, result, patches)
            review.save(cache, result)
        index += 1
        findings.extend(result["findings"])
        # Old, completed batches predate summaries. Keep their findings and make
        # the original patch of every file available to the final reviewer.
        summary = result.get("summary") or legacy_summary(batch)
        reports.append({"paths": [r["path"] for r in batch], "summary": summary,
                        "findings": result["findings"]})

    if len(batches) > 1:
        current(target)
        print(f"PR #{pr['number']} {target['head']} cross-batch review ({len(batches)} batches)", flush=True)
        payload = {**common, "batches": reports}
        if previous:
            payload["previous"] = previous
        cache = directory / f"final-{digest([payload, patches])}.json"
        if cache.exists():
            result = json.loads(cache.read_text())
        else:
            result = asyncio.run(assess(payload, source_reader(revisions), patches))
        findings.extend(validate(result, all_rows))
        if not result.get("summary"):
            raise ValueError("Missing final review summary")
        carry_forward(previous, result, patches)
        review.save(cache, result)

    current(target)
    paths = {r["path"]: r["previous"] or r["path"] for r in all_rows}
    combined = carry_forward(previous, result, patches)
    for issue in findings:
        path = issue["path"] if issue["side"] == "head" else paths[issue["path"]]
        url = f"{review.BASE}/blob/{revisions[issue['side']]}/{quote(path)}#L{issue['line']}"
        entry = {**issue, "url": url}
        if entry not in combined:
            combined.append(entry)
    context = {"mergeBase": merge, "policy": digest(guidelines), "summary": result.get("summary", ""),
               "findings": combined, "from": start, "files": len(all_rows), "batches": len(batches),
               "resolved": result.get("resolved", [])}
    scope = f"自 `{start}` 增量审查" if previous else "审查"
    lines = [f"### Software Factory · {'需要修改' if combined else '审查通过'}",
             f"{scope}提交 `{target['head']}`，共 {len(all_rows)} 个文件。"]
    if len(batches) > 1:
        lines.append(f"已完成 {len(batches)} 批审查和跨批次复核。")
    for issue in combined:
        text = issue["description"].translate(str.maketrans("@<>[]", "＠＜＞［］"))
        lines.append(f"- **{issue['severity']}** [查看代码]({issue['url']}) {text}")
    return "\n\n".join(lines), context


def process(target, directory, publish):
    directory.mkdir(parents=True, exist_ok=True)
    receipt = directory / "receipt.json"
    if receipt.exists():
        return
    published = target
    pending = directory / "posting"
    if publish and pending.exists():
        # Reconcile the exact attempted write even if the base moved since then.
        attempt = json.loads(pending.read_text())
        body, blocked = attempt["body"], attempt["blocked"]
        context = attempt.get("context")
        published = attempt.get("target", target)
        if context and signed(attempt["target"], body.split("\n", 1)[1], blocked, context) != body:
            raise ValueError("Pending review signature mismatch")
    else:
        text, context = review_pull(target, directory)
        blocked = bool(context["findings"])
        if not publish:
            print(f"Preview: blocked={blocked}")
            return
        body = signed(target, text, blocked, context)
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
        review.save(pending, {"body": body, "blocked": blocked, "target": target, "context": context})
        posted = json.loads(review.gh("api", "--hostname", "github.com", "--method", "POST",
                                      f"repos/{review.REPO}/{path}", "-f", f"body={body}"))
        previous = api(f"issues/comments/{posted['id']}")
        if not matches(previous):
            raise RuntimeError("Published review does not match")
    record = {**published, "blocked": blocked, "url": previous["html_url"]}
    if context:
        record.update(context=context, body=body)
    pr_ci.enqueue(directory, target, previous)
    review.save(receipt, record)
    pending.unlink(missing_ok=True)
    print(previous["html_url"], "blocked" if blocked else "clean", flush=True)


def review_directory(target):
    base = "alpha" if target["branch"] == "alpha" else hashlib.sha256(
        (target["branch"] + ":" + target["base"]).encode()).hexdigest()
    return ROOT / str(target["pull"]) / base / target["head"]


def eligible(target):
    directory = review_directory(target)
    retry = directory / "retry.json"
    delivery = (directory / pr_ci.TRIGGER).exists() and os.getenv("SOFTWARE_FACTORY_PR_CI") == "ci.yml"
    return (delivery or not (directory / "receipt.json").exists()) and (
        not retry.exists() or json.loads(retry.read_text())["after"] <= time.time())


def run_pull(target, publish, explicit=False):
    directory = review_directory(target)
    directory.mkdir(parents=True, exist_ok=True)
    retry = directory / "retry.json"
    # Manual reviews of another PR can run during an automatic scan.
    with (ROOT / str(target["pull"]) / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            if explicit:
                raise RuntimeError("PR already under review")
            return
        if not explicit and not eligible(target):
            return
        try:
            process(target, directory, publish)
            if publish:
                pr_ci.deliver(directory, target, api, current)
            retry.unlink(missing_ok=True)
        except Exception:
            if not explicit:
                delay = min(3600, 2 * json.loads(retry.read_text())["delay"]) if retry.exists() else 120
                review.save(retry, {"delay": delay, "after": time.time() + delay})
            raise


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--pr", type=int)
    parser.add_argument("--publish", action="store_true")
    args = parser.parse_args()
    if not review.SLUG.fullmatch(review.REPO) or (args.pr is not None and args.pr <= 0):
        parser.error("Invalid repository or pull request")
    ROOT.mkdir(parents=True, exist_ok=True)
    if args.pr:
        target = identity(api(f"pulls/{args.pr}"))
        if not target:
            raise ValueError("Ineligible PR")
        run_pull(target, args.publish, explicit=True)
        return 0

    def discover():
        pulls = pages("pulls?state=open&sort=updated&direction=desc")
        return [target for pr in pulls if (target := identity(pr)) and eligible(target)]

    with (ROOT / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return dispatch(discover, lambda target: run_pull(target, args.publish))


if __name__ == "__main__":
    raise SystemExit(main())
