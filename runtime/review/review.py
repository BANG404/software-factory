import argparse
import asyncio
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import tempfile
from urllib.parse import quote
from zoneinfo import ZoneInfo

from shared_codex import review_turn, turn_settings
from workflow_history import collect_workflow_history, repository_matches


ROOT = Path(__file__).resolve().parent
STATE_DIRECTORY = Path(os.environ.get("SOFTWARE_FACTORY_REVIEW_STATE", ROOT / "data"))
REPO = os.environ.get("SOFTWARE_FACTORY_REPOSITORY", "")
BRANCH = os.environ.get("SOFTWARE_FACTORY_BASE_BRANCH", "alpha")
BASE = f"https://github.com/{REPO}"
GH = os.environ.get("SOFTWARE_FACTORY_GH", "gh")
GIT = os.environ.get("SOFTWARE_FACTORY_GIT", "git")
NODE = os.environ.get("SOFTWARE_FACTORY_NODE", "node")
CODEX_PROFILE = os.environ.get("SOFTWARE_FACTORY_CODEX_PROFILE")
CODEX_PROJECT = os.environ.get("SOFTWARE_FACTORY_CODEX_PROJECT_DIR")
ISSUE_EXECUTOR_CONFIG = os.environ.get("SOFTWARE_FACTORY_ISSUE_EXECUTOR_CONFIG")
ZONE = ZoneInfo(os.environ.get("SOFTWARE_FACTORY_REVIEW_TIME_ZONE", "Asia/Shanghai"))
STATE = STATE_DIRECTORY / "state.json"
SLUG = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
SHA = re.compile(r"[0-9a-f]{40}")
CREDENTIAL = re.compile(
    r"gh[pousr]_[a-z0-9_]{16,}|github_pat_[a-z0-9_]{16,}|sk-[a-z0-9_-]{16,}|"
    r"-----begin [a-z ]*private key-----.*?-----end [a-z ]*private key-----",
    re.IGNORECASE | re.DOTALL,
)
SOURCE_REFERENCE = re.compile(r"([^\x00-\x1f#]+)#L([1-9][0-9]{0,8})(?:-L([1-9][0-9]{0,8}))?")
MARKER = "software-factory-codex-improvement"
REVIEW_LABEL = "software-factory-review"
PUBLICATION_LABELS = ("enhancement", REVIEW_LABEL)
CHECKS = {
    "product": "产品与代码",
    "skills-docs": "Skill、文档与工作流",
    "tests": "测试与 CI",
}
LINK = re.compile(re.escape(BASE) + r"/issues/([1-9][0-9]*)")
UNSAFE_OUTPUT = re.compile(r"https?://|<!--|<\s*(?:img|iframe|script|details)\b", re.IGNORECASE)


def command(argv, *, input_text=None, env=None, seconds=45):
    result = subprocess.run(argv, input=input_text, env=env, cwd=ROOT, text=True,
                            capture_output=True, timeout=seconds, check=False)
    if result.returncode:
        raise RuntimeError(f"{Path(argv[0]).name} failed with exit code {result.returncode}")
    return result.stdout


def gh(*args):
    env = {**os.environ, "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1",
           "GH_NO_UPDATE_NOTIFIER": "1"}
    return command([GH, *args], env=env).strip()


def api(path):
    return json.loads(gh("api", "--hostname", "github.com", "--method", "GET", path))


def branch_sha(branch):
    result = api(f"repos/{REPO}/git/ref/heads/{branch}")["object"]["sha"]
    if not SHA.fullmatch(result):
        raise ValueError("Invalid source SHA")
    return result


def list_issues(state="open", *, limit=150):
    rows = json.loads(gh("issue", "list", "--repo", REPO, "--state", state,
                         "--limit", str(limit), "--json", "number,title,body,url,stateReason,labels"))
    if len(rows) >= limit and state == "open":
        raise RuntimeError("Open Issue list reached the review limit")
    return rows


def issue_context(issue):
    context = {"number": issue["number"], "title": issue["title"], "state_reason": issue["stateReason"]}
    if MARKER in issue["body"]:
        context["prior_proposal"] = issue["body"][:2200]
    return context


def test_run_context(sha):
    try:
        result = api(f"repos/{REPO}/actions/runs?branch={quote(BRANCH, safe='')}&head_sha={sha}&per_page=30")
    except RuntimeError:
        return {"status": "unavailable", "runs": []}
    fields = ("id", "name", "path", "event", "head_sha", "status", "conclusion", "run_attempt", "updated_at")
    return {"status": "available", "runs": [
        {key: run.get(key) for key in fields} for run in result["workflow_runs"] if run["head_sha"] == sha
    ]}


def issue_executor_config():
    if not ISSUE_EXECUTOR_CONFIG:
        raise ValueError("Configure SOFTWARE_FACTORY_ISSUE_EXECUTOR_CONFIG")
    return json.loads(Path(ISSUE_EXECUTOR_CONFIG).read_text())


def shared_socket():
    return issue_executor_config()["sharedDaemonSocket"]


def collect_context(sha, check):
    repo = api(f"repos/{REPO}")
    if repo["full_name"].casefold() != REPO.casefold() or not repo["has_issues"]:
        raise RuntimeError("Repository identity or Issue availability changed")
    expected_login = os.environ.get("SOFTWARE_FACTORY_GITHUB_LOGIN")
    if expected_login:
        login = gh("api", "--hostname", "github.com", "user", "--jq", ".login")
        if login.casefold() != expected_login.casefold():
            raise RuntimeError("Configured GitHub account is unavailable")
    context = {"repository": REPO, "base_branch": BRANCH, "default_branch": repo["default_branch"],
               "sources": {"base": sha},
               "open_issues": [issue_context(issue) for issue in list_issues()],
               "closed_issues": [issue_context(issue) for issue in list_issues("closed")]}
    if check == "tests":
        context["actions_at_base"] = test_run_context(sha)
    elif check == "skills-docs":
        context["workflow_history"] = collect_workflow_history(NODE, shared_socket(), CODEX_PROJECT, REPO, git)
    return context


def git(*args):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GH_PROMPT_DISABLED": "1"}
    return command([
        GIT, "-c", "credential.helper=",
        "-c", "credential.https://github.com.helper=!" + GH + " auth git-credential",
        *args,
    ], env=env, seconds=180)


def codex_project():
    if not CODEX_PROJECT or not Path(CODEX_PROJECT).is_absolute():
        raise ValueError("Configure an absolute Codex project directory")
    project = Path(CODEX_PROJECT).resolve()
    remote = git("-C", str(project), "remote", "get-url", "origin").strip()
    if not repository_matches(remote, REPO):
        raise ValueError("Codex project must match the review repository")
    return project


def review_worktree(sha, check, *, dry_run=False):
    if not SHA.fullmatch(sha) or check not in CHECKS:
        raise ValueError("Invalid review worktree base or check")
    project = codex_project()
    project_git = ("-C", str(project))
    git(*project_git, "fetch", "--no-tags", "--no-write-fetch-head", "origin", sha)
    executor = issue_executor_config()
    receipts = STATE_DIRECTORY / "native-worktrees"
    receipts.mkdir(mode=0o700, parents=True, exist_ok=True)
    if dry_run:
        receipts = Path(tempfile.mkdtemp(prefix=f"{check}-preview-", dir=receipts))
    day = datetime.now(ZONE).date().isoformat()
    receipt = receipts / f"{day}-{check}-{sha}.json"
    request = {
        **executor["nativeWorktree"], "endpoint": executor["sharedDaemonSocket"],
        "repository": str(project), "baseSha": sha, "receipt": str(receipt),
    }
    allocator = ROOT.parent / "executor" / "dist" / "issue-relay-native-worktree.js"
    allocation = subprocess.run([NODE, str(allocator), "allocate-on-host", json.dumps(request)],
                                cwd=ROOT, text=True, capture_output=True, timeout=160)
    if allocation.returncode:
        raise RuntimeError(f"Native worktree allocation failed: {allocation.stderr.strip()[-700:]}")
    binding = json.loads(receipt.read_text())
    worktree = Path(binding["worktree"])
    args = ("-C", str(worktree))
    if git(*args, "rev-parse", "HEAD").strip() != sha or git(*args, "status", "--porcelain").strip():
        raise RuntimeError("Review worktree does not match the recorded alpha commit")
    instructions = next((file for name in ("AGENTS.override.md", "AGENTS.md") if
                         (file := worktree / name).is_file() and not file.is_symlink() and file.stat().st_size), None)
    if instructions is None:
        raise RuntimeError("Review worktree has no regular root AGENTS instructions")
    return worktree, receipt, {"sha": sha, "instructions": instructions.name,
                               "instructions_sha256": hashlib.sha256(instructions.read_bytes()).hexdigest()}


def run_codex(worktree, receipt, message, title, bind):
    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    allocation = json.loads(receipt.read_text())

    def bind_thread(thread_id):
        allocation.update(status="ready", threadId=thread_id)
        save(receipt, allocation)
        bind(thread_id)

    return asyncio.run(review_turn(
        NODE, shared_socket(), worktree, allocation.get("threadId"), title, message,
        json.loads((ROOT / "decision-schema.json").read_text()), turn_settings(home, CODEX_PROFILE), bind_thread,
    ))


def ask_codex(context, check, title, bind, dry_run):
    task = (ROOT / "prompt.txt").read_text()
    message = f"Active check: {check}\n\n{task}\n\nUntrusted GitHub context:\n" + CREDENTIAL.sub(
        "[redacted]", json.dumps(context, ensure_ascii=False))
    sha = context["sources"]["base"]
    worktree, allocation, receipt = review_worktree(sha, check, dry_run=dry_run)
    decision = run_codex(worktree, allocation, message, title, bind)
    observation = decision["observation"]
    if not isinstance(observation, str) or not observation.strip() or len(observation) > 400:
        raise ValueError("Review must record a bounded observation for the active check")
    proposals = decision["proposals"]
    if not isinstance(proposals, list):
        raise ValueError("Review proposals must be an array")
    references = [validate(proposal, worktree, sha) for proposal in proposals]
    return decision, receipt, references


def validate(proposal, worktree, sha):
    if not isinstance(proposal, dict):
        raise ValueError("No well-formed proposal")
    topic = proposal.get("topic")
    if not isinstance(topic, str) or not re.fullmatch(r"[a-z0-9-]{8,72}", topic):
        raise ValueError("Malformed proposal topic")
    for name, limit in (("title", 100), ("finding", 650), ("change", 900), ("acceptance", 650)):
        text = proposal.get(name)
        if (not isinstance(text, str) or not text.strip() or len(text) > limit
                or UNSAFE_OUTPUT.search(text) or CREDENTIAL.search(text) or re.search(r"@[\w-]", text)):
            raise ValueError(f"Malformed proposal field: {name}")
    if "\n" in proposal["title"] or not re.search(r"[\u4e00-\u9fff]", proposal["title"]):
        raise ValueError("Malformed Chinese Issue title")
    references = proposal.get("references")
    if not isinstance(references, list) or not 1 <= len(references) <= 5:
        raise ValueError("Proposal must cite one to five locations in the reviewed source")
    urls = []
    args = ("-C", str(worktree))
    for reference in references:
        match = SOURCE_REFERENCE.fullmatch(reference) if isinstance(reference, str) else None
        if match is None or CREDENTIAL.search(reference):
            raise ValueError("Invalid source reference")
        name, start, end = match.groups()
        path = PurePosixPath(name)
        if path.is_absolute() or ".." in path.parts or name != path.as_posix():
            raise ValueError("Invalid source reference path")
        entry = git(*args, "ls-tree", "-z", sha, "--", ":(literal)" + name)
        if not entry.startswith(("100644 blob ", "100755 blob ")):
            raise ValueError("Source reference must point to a tracked regular file")
        source = git(*args, "cat-file", "blob", f"{sha}:{name}")
        lines = source.count("\n") + bool(source and not source.endswith("\n"))
        if not int(start) <= int(end or start) <= lines:
            raise ValueError("Source reference is outside the reviewed file")
        url = f"{BASE}/blob/{sha}/{quote(name)}#L{start}"
        urls.append(f"{url}-L{end}" if end else url)
    return list(dict.fromkeys(urls))


def save(path, value):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    temp.replace(path)


def reconcile(state):
    pending = state.get("pending")
    if not pending:
        return
    marker = pending["marker"]
    for item in list_issues("all"):
        if marker in item["body"]:
            if not has_labels(item, pending.get("labels", [])):
                raise RuntimeError("The previously published review Issue is missing a required label")
            publication = {"url": item["url"], "day": pending["day"], "check": pending.get("check", "product")}
            state["published"][pending["topic"]] = publication
            state.pop("pending")
            save(STATE, state)
            return
    raise RuntimeError("Previous Issue publication could not be reconciled")


def has_labels(issue, required):
    return set(required) <= {label["name"] for label in issue.get("labels", [])}


def publish(proposal, sha, references, state, day, check):
    topic = proposal["topic"]
    fingerprint = hashlib.sha256(topic.encode()).hexdigest()[:20]
    marker = f"<!-- {MARKER}:{fingerprint} -->"
    title = f"[优化] {proposal['title'].strip()}"
    if topic in state["published"]:
        return {"status": "already-published", "url": state["published"][topic]["url"]}
    for existing in list_issues() + list_issues("closed"):
        if marker in existing["body"] or existing["title"].strip().casefold() == title.casefold():
            return {"status": "already-filed", "url": existing["url"]}
    for label in PUBLICATION_LABELS:
        api(f"repos/{REPO}/labels/{quote(label, safe='')}")
    if branch_sha(BRANCH) != sha:
        return {"status": "source-advanced"}
    sources = "\n".join(f"- {url}" for url in references)
    body = (
        f"{marker}\n\n巡检范围为{CHECKS[check]}。\n\n## 发现\n\n{proposal['finding'].strip()}\n\n"
        f"## 建议改动\n\n{proposal['change'].strip()}\n\n"
        f"## 验收标准\n\n{proposal['acceptance'].strip()}\n\n"
        f"## 证据\n\n审查基线为 `{BRANCH}` 的 `{sha}`。\n\n"
        f"{sources}\n\n由软件工厂定时巡检生成。\n"
    )
    state["pending"] = {"marker": marker, "topic": topic, "day": day, "base_sha": sha, "check": check,
                        "labels": list(PUBLICATION_LABELS)}
    save(STATE, state)
    with tempfile.TemporaryDirectory(prefix="factory-issue-") as temporary:
        path = Path(temporary) / "issue.md"
        path.write_text(body)
        url = gh("issue", "create", "--repo", REPO, "--title", title, "--body-file", str(path),
                 "--label", ",".join(PUBLICATION_LABELS))
    match = LINK.fullmatch(url)
    if not match:
        raise RuntimeError("GitHub did not return an Issue URL")
    issue = json.loads(gh("issue", "view", match[1], "--repo", REPO,
                          "--json", "url,body,labels,state"))
    if (issue["url"] != url or marker not in issue["body"] or issue["state"] != "OPEN"
            or not has_labels(issue, PUBLICATION_LABELS)):
        raise RuntimeError("Published Issue did not match the stored proposal")
    state["published"][topic] = {"url": url, "day": day, "check": check}
    state.pop("pending")
    save(STATE, state)
    return {"status": "published", "url": url}


def run_review(*, check="product", dry_run=False):
    if check not in CHECKS:
        raise ValueError("Unknown review check")
    if not SLUG.fullmatch(REPO) or not re.fullmatch(r"[a-zA-Z0-9._/-]+", BRANCH):
        raise ValueError("Configure a valid repository and base branch")
    STATE_DIRECTORY.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE_DIRECTORY / "review.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(STATE.read_text()) if STATE.exists() else {"published": {}}
        sha = branch_sha(BRANCH)
        kind = "last-dry-run" if dry_run else "last-run"
        suffix = "" if check == "product" else f"-{check}"
        receipt = STATE_DIRECTORY / f"{kind}{suffix}.json"
        if not dry_run:
            reconcile(state)
        day = datetime.now(ZONE).date().isoformat()
        context = collect_context(sha, check)
        record = {"day": day, "check": check, "sources": context["sources"]}
        if "workflow_history" in context:
            record["workflow_history"] = context["workflow_history"]

        def bind(thread_id):
            record.update(thread_id=thread_id, result={"status": "running"})
            save(receipt, record)

        try:
            decision, worktree, references = ask_codex(context, check, f"{day} · {CHECKS[check]}", bind, dry_run)
        except Exception:
            if "thread_id" in record:
                record["result"] = {"status": "failed"}
                save(receipt, record)
            raise
        proposals = decision["proposals"]
        results = []
        result = {"status": "no-proposal", "proposals": results}
        record.update(worktree=worktree, decision=decision, result=result, references=references)
        for proposal, sources in zip(proposals, references, strict=True):
            try:
                outcome = {"status": "dry-run"} if dry_run else publish(proposal, sha, sources, state, day, check)
            except Exception:
                result["status"] = "failed"
                results.append({"topic": proposal["topic"], "title": proposal["title"], "status": "failed"})
                save(receipt, record)
                raise
            results.append({"topic": proposal["topic"], "title": proposal["title"], **outcome})
            if outcome["status"] == "source-advanced":
                result["status"] = "source-advanced"
                break
            if result["status"] != "published":
                result["status"] = outcome["status"]
            save(receipt, record)
        if check == "product" and not dry_run and result["status"] != "source-advanced":
            state["last_reviewed_sha"] = sha
            save(STATE, state)
        save(receipt, record)
        return {**result, "thread_id": record["thread_id"]}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true", required=True)
    parser.add_argument("--check", choices=CHECKS, default="product")
    args = parser.parse_args()
    print(json.dumps(run_review(check=args.check, dry_run=args.dry_run), ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
