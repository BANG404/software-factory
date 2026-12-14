import argparse
import asyncio
from datetime import date, datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shlex
import subprocess
import sys
import tempfile
from urllib.parse import quote
from zoneinfo import ZoneInfo

from shared_codex import review_turn, turn_settings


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
    r"gh[pousr]_[a-z0-9_]{16,}|github_pat_[a-z0-9_]{16,}|\bsk-[a-z0-9_-]{16,}|"
    r"-----begin [a-z ]*private key-----.*?-----end [a-z ]*private key-----",
    re.IGNORECASE | re.DOTALL,
)
SOURCE_REFERENCE = re.compile(r"([^\x00-\x1f#]+)#L([1-9][0-9]{0,8})(?:-L([1-9][0-9]{0,8}))?")
MARKER = "software-factory-codex-improvement"
REVIEW_LABEL = "software-factory-review"
PUBLICATION_LABELS = ("enhancement", REVIEW_LABEL)
# Keys are (important, urgent). Only the publisher assigns a quadrant label.
QUADRANTS = {
    ("yes", "yes"): "Q1-重要且紧急",
    ("yes", "no"): "Q2-重要不紧急",
    ("no", "yes"): "Q3-紧急不重要",
    ("no", "no"): "Q4-不重要不紧急",
}
CHECKS = {
    "product": "产品与代码",
    "skills-docs": "Skill、文档与工作流",
    "tests": "测试与 CI",
}
CATEGORIES = {
    "缺陷": "incorrect product behavior, reliability failures or data loss",
    "安全": "access control, privacy or unsafe operations",
    "性能": "latency, throughput or resource use",
    "体验": "usability or accessibility",
    "维护": "code structure, dependencies or maintainability",
    "文档": "incorrect or missing instructions, Skill guidance or examples",
    "流程": "development workflow, automation or handoffs",
    "测试": "missing scenarios, assertions, fixtures or browser regression coverage",
    "本地验证": "local verification commands, affected checks or input selection",
    "CI": "gate execution, skipped suites, job dependencies or CI reporting",
    "打包": "builds, bundled dependencies or packaging checks",
    "发布": "promotion, deployment, rollback or release acceptance",
}
REVIEW_PREFIXES = {f"[{category}]".casefold() for category in CATEGORIES} | {"[优化]"}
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
                         "--limit", str(limit), "--json", "title,body,url,labels,state,author"))
    if len(rows) >= limit and state == "open":
        raise RuntimeError("Open Issue list reached the review limit")
    return rows


def issue_executor_config():
    if not ISSUE_EXECUTOR_CONFIG:
        raise ValueError("Configure SOFTWARE_FACTORY_ISSUE_EXECUTOR_CONFIG")
    return json.loads(Path(ISSUE_EXECUTOR_CONFIG).read_text())


def shared_socket():
    return issue_executor_config()["sharedDaemonSocket"]


def verify_publisher():
    repo = api(f"repos/{REPO}")
    if repo["full_name"].casefold() != REPO.casefold() or not repo["has_issues"]:
        raise RuntimeError("Repository identity or Issue availability changed")
    expected_login = os.environ.get("SOFTWARE_FACTORY_GITHUB_LOGIN")
    if expected_login:
        login = gh("api", "--hostname", "github.com", "user", "--jq", ".login")
        if login.casefold() != expected_login.casefold():
            raise RuntimeError("Configured GitHub account is unavailable")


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
    remote = git("-C", str(project), "remote", "get-url", "origin").strip().casefold().rstrip("/").removesuffix(".git")
    repo = REPO.casefold()
    if remote not in {f"https://github.com/{repo}", f"git@github.com:{repo}", f"ssh://git@github.com/{repo}"}:
        raise ValueError("Codex project must match the review repository")
    return project


def review_worktree(sha, check, *, dry_run=False, slot=None):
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
    day = slot or datetime.now(ZONE).date().isoformat()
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


def run_codex(worktree, receipt, message, title, bind, journal):
    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    allocation = json.loads(receipt.read_text())

    def bind_thread(thread_id):
        allocation.update(status="ready", threadId=thread_id)
        save(receipt, allocation)
        bind(thread_id)

    def remember(turn_id):
        if turn_id:
            allocation["pendingTurn"] = turn_id
        else:
            allocation.pop("pendingTurn", None)
        save(receipt, allocation)

    return asyncio.run(review_turn(
        NODE, shared_socket(), worktree, allocation.get("threadId"), title, message,
        turn_settings(home, CODEX_PROFILE), bind_thread, journal=journal,
        pending=allocation.get("pendingTurn"), remember=remember,
    ))


def validate(proposal, worktree, sha):
    if not isinstance(proposal, dict):
        raise ValueError("No well-formed proposal")
    topic = proposal.get("topic")
    if not isinstance(topic, str) or not re.fullmatch(r"[a-z0-9-]{8,72}", topic):
        raise ValueError("Malformed proposal topic")
    category = proposal.get("category")
    if not isinstance(category, str) or category not in CATEGORIES:
        raise ValueError("Choose one review category: " + ", ".join(CATEGORIES))
    for axis in ("important", "urgent"):
        if proposal.get(axis) not in ("yes", "no"):
            raise ValueError(f"Choose yes or no for --{axis}")
    for name, limit in (("title", 100), ("finding", 650), ("change", 900), ("acceptance", 650),
                        ("impact", 150), ("timing", 150)):
        text = proposal.get(name)
        if (not isinstance(text, str) or not text.strip() or len(text) > limit
                or UNSAFE_OUTPUT.search(text) or CREDENTIAL.search(text) or re.search(r"@[\w-]", text)):
            raise ValueError(f"Malformed proposal field: {name}")
    for name in ("title", "impact", "timing"):
        text = proposal[name]
        if text.splitlines() != [text] or not re.search(r"[\u4e00-\u9fff]", text):
            raise ValueError(f"Expected one line of Chinese text for {name}")
    if proposal["title"].lstrip().startswith(("[", "【", "［")):
        raise ValueError("Supply a title without a prefix. Use --category separately")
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


def matches_review_labels(issue, entry):
    if not has_labels(issue, PUBLICATION_LABELS):
        return False
    if "quadrant" not in entry:
        return True  # Recover a write prepared before quadrant labels were introduced.
    assigned = {label["name"] for label in issue["labels"]}
    return assigned.intersection(QUADRANTS.values()) == {entry["quadrant"]}


def topic_marker(topic):
    fingerprint = hashlib.sha256(topic.encode()).hexdigest()[:20]
    return f"<!-- {MARKER}:{fingerprint} -->"


def title_key(title):
    """Keep duplicate detection stable when a review is reclassified."""
    text = title.strip().casefold()
    prefix, separator, rest = text.partition("]")
    return rest.lstrip() if prefix + separator in REVIEW_PREFIXES else text


def prepare(proposal, config, journal):
    sha, check = config["sha"], config["check"]
    references = validate(proposal, Path(config["worktree"]), sha)
    topic = proposal["topic"]
    path = journal / f"{topic}.json"
    if path.exists():
        prior = json.loads(path.read_text())
        if prior["status"] == "pending":
            raise RuntimeError("Already prepared. Reconcile the original Issue before continuing")
        return prior["status"] if prior["status"] in ("dry-run", "source-advanced") else "duplicate"
    if (journal / "done").exists():
        raise RuntimeError("Review is already complete")
    state = json.loads(STATE.read_text()) if STATE.exists() else {"published": {}}
    title = f"[{proposal['category']}] {proposal['title'].strip()}"
    quadrant = QUADRANTS[proposal["important"], proposal["urgent"]]
    entry = {"topic": topic, "title": title, "quadrant": quadrant}
    if config["dry_run"]:
        save(path, {**entry, "status": "dry-run"})
        return "dry-run"
    verify_publisher()
    marker = topic_marker(topic)
    if topic in state["published"]:
        save(path, {**entry, "status": "already-published", "url": state["published"][topic]["url"]})
        return "duplicate"
    key = title_key(title)
    for existing in list_issues() + list_issues("closed"):
        if marker in existing["body"] or title_key(existing["title"]) == key:
            save(path, {**entry, "status": "already-filed", "url": existing["url"]})
            return "duplicate"
    labels = (*PUBLICATION_LABELS, quadrant)
    for label in labels:
        api(f"repos/{REPO}/labels/{quote(label, safe='')}")
    if branch_sha(BRANCH) != sha:
        save(path, {**entry, "status": "source-advanced"})
        return "source-advanced"
    sources = "\n".join(f"- {url}" for url in references)
    body = (
        f"{marker}\n\n巡检范围为{CHECKS[check]}。\n\n"
        f"**四象限判断**　{quadrant}\n\n"
        f"- **影响**　{proposal['impact'].strip()}\n"
        f"- **时效**　{proposal['timing'].strip()}\n\n"
        f"## 发现\n\n{proposal['finding'].strip()}\n\n"
        f"## 建议改动\n\n{proposal['change'].strip()}\n\n"
        f"## 验收标准\n\n{proposal['acceptance'].strip()}\n\n"
        f"## 证据\n\n审查基线为 `{BRANCH}` 的 `{sha}`。\n\n"
        f"{sources}\n\n由软件工厂定时巡检生成。\n"
    )
    body_path = path.with_suffix(".md")
    body_path.write_text(body)
    save(path, {**entry, "status": "pending", "body_sha256": hashlib.sha256(body.encode()).hexdigest()})
    return shlex.join(["GH_HOST=github.com", "GH_PROMPT_DISABLED=1", GH, "issue", "create",
                       "--repo", REPO, "--title", title, "--body-file", str(body_path),
                       "--label", ",".join(labels)])


def review_prompt(config, session):
    categories = "\n".join(f"- {name}: {description}" for name, description in CATEGORIES.items())
    command_line = shlex.join([sys.executable, "-I", "-B", str(ROOT / "review_issue.py"), str(session)])
    done = shlex.join(["touch", "--", str(session.parent / "issues" / "done")])
    if config["dry_run"]:
        mode = "DRY RUN. Only read GitHub. Never create Issues or make any external writes."
    else:
        mode = (
            "LIVE. You are authorized to create only validated review Issues in the specified repository. "
            "For each approved finding, execute the exact gh issue create command printed by preflight yourself, "
            "once, immediately. Verify the returned URL, title, body, state and all three labels "
            "(including exactly one matching quadrant) with gh issue view "
            "before preparing another finding. If the result is ambiguous, look up the marker on GitHub. "
            "Never rerun create. On a retry, skip already verified Issues from this session."
        )
    return (f"Run the `{config['check']}` check for {REPO} at {BRANCH} {config['sha']}.\n"
            f"{mode}\nPreflight: {command_line}\nCompletion: {done}\n\n"
            + (ROOT / "prompt.txt").read_text().replace("{categories}", categories))


def collect(journal, state, day, check, dry_run):
    entries = [json.loads(path.read_text()) for path in sorted(journal.glob("*.json"))]
    for item in entries:
        if not re.fullmatch(r"[a-z0-9-]{8,72}", item["topic"]):
            raise ValueError("Invalid review topic")
        if item["status"] == "published" and state["published"].get(item["topic"], {}).get("url") != item["url"]:
            raise RuntimeError("Missing verified publication")
    pending = [item for item in entries if item["status"] == "pending"]
    if pending:
        if dry_run:
            raise RuntimeError("Unexpected publication in preview")
        issues = list_issues("all")
        login = os.environ.get("SOFTWARE_FACTORY_GITHUB_LOGIN")
        for entry in pending:
            marker = topic_marker(entry["topic"])
            matches = [issue for issue in issues if marker in issue["body"]]
            if len(matches) != 1:
                raise RuntimeError("Cannot uniquely reconcile the prepared Issue")
            issue = matches[0]
            body = issue["body"].replace("\r\n", "\n").rstrip() + "\n"
            if (not LINK.fullmatch(issue["url"]) or issue["state"] != "OPEN"
                    or issue["title"] != entry["title"] or not matches_review_labels(issue, entry)
                    or (login and issue["author"]["login"].casefold() != login.casefold())
                    or hashlib.sha256(body.encode()).hexdigest() != entry["body_sha256"]):
                raise RuntimeError("Published Issue did not match the prepared finding")
            entry.update(status="published", url=issue["url"])
            state["published"][entry["topic"]] = {"url": issue["url"], "day": day, "check": check}
        save(STATE, state)
        for entry in pending:
            save(journal / f"{entry['topic']}.json", entry)
    status = next((s for s in ("source-advanced", "published", "dry-run", "already-filed", "already-published")
                   if any(item["status"] == s for item in entries)), "no-proposal")
    return {"status": status, "proposals": entries}


def run_review(*, check="product", dry_run=False, slot=None):
    if slot is not None and date.fromisoformat(slot).isoformat() != slot:
        raise ValueError("Invalid review date")
    if check not in CHECKS:
        raise ValueError("Unknown review check")
    if not SLUG.fullmatch(REPO) or not re.fullmatch(r"[a-zA-Z0-9._/-]+", BRANCH):
        raise ValueError("Configure a valid repository and base branch")
    STATE_DIRECTORY.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE_DIRECTORY / "review.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        state = json.loads(STATE.read_text()) if STATE.exists() else {"published": {}}
        kind = "last-dry-run" if dry_run else "last-run"
        suffix = "" if check == "product" else f"-{check}"
        receipt = STATE_DIRECTORY / f"{kind}{suffix}.json"
        if not dry_run:
            verify_publisher()
            reconcile(state)
        day = slot or datetime.now(ZONE).date().isoformat()
        previous = json.loads(receipt.read_text()) if slot and not dry_run and receipt.exists() else {}
        resume = previous.get("day") == day and previous.get("check") == check and "session" in previous
        if resume and previous.get("complete"):
            return {**previous["result"], "thread_id": previous["thread_id"]}
        sha = previous["sources"]["base"] if resume else branch_sha(BRANCH)
        worktree, allocation, evidence = review_worktree(sha, check, dry_run=dry_run, slot=slot)
        if resume:
            session = Path(previous["session"])
            config = json.loads(session.read_text())
            if (config["worktree"] != str(worktree) or config["REPOSITORY"] != REPO
                    or config["sha"] != sha or config["check"] != check or config["dry_run"] != dry_run):
                raise RuntimeError("Review session binding changed")
        else:
            session = Path(tempfile.mkdtemp(dir=STATE_DIRECTORY, prefix=f"{day}-{check}-")) / "session.json"
            config = {"REPOSITORY": REPO, "BASE_BRANCH": BRANCH, "GH": GH, "GIT": GIT,
                      "GITHUB_LOGIN": os.environ.get("SOFTWARE_FACTORY_GITHUB_LOGIN", ""),
                      "REVIEW_STATE": str(STATE_DIRECTORY.resolve()), "sha": sha, "check": check,
                      "worktree": str(worktree), "dry_run": dry_run}
            save(session, config)
            (session.parent / "issues").mkdir(mode=0o700)
        journal = session.parent / "issues"
        record = previous if resume else {"day": day, "check": check, "sources": {"base": sha},
                                          "worktree": evidence, "session": str(session)}

        def bind(thread_id):
            record.update(thread_id=thread_id, result={"status": "running"})
            save(receipt, record)

        try:
            pending = json.loads(allocation.read_text()).get("pendingTurn")
            if resume and not pending and not record.get("turn_completed"):
                # Never start another writer until every previous intent is accounted for.
                collect(journal, state, day, check, dry_run)
            if pending or not record.get("turn_completed"):
                if not pending:
                    (journal / "done").unlink(missing_ok=True)
                run_codex(worktree, allocation, review_prompt(config, session), f"{day} · {CHECKS[check]}",
                          bind, journal)
                record["turn_completed"] = (journal / "done").is_file()
                save(receipt, record)
            result = collect(journal, state, day, check, dry_run)
            if not record["turn_completed"]:
                raise RuntimeError("Agent did not complete the review")
        except Exception:
            if "thread_id" in record:
                record["result"] = {"status": "failed"}
                save(receipt, record)
            raise
        record.update(result=result, complete=True)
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
    run_review(check=args.check, dry_run=args.dry_run)


if __name__ == "__main__":
    main()
