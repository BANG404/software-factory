import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from zoneinfo import ZoneInfo


from github_tools import CREDENTIAL, SLUG, api as github_api, gh as github_cli


ROOT = Path(__file__).resolve().parent
STATE_DIRECTORY = Path(os.environ.get("SOFTWARE_FACTORY_REVIEW_STATE", ROOT / "data"))
REPO = os.environ.get("SOFTWARE_FACTORY_REPOSITORY", "")
BRANCH = os.environ.get("SOFTWARE_FACTORY_BASE_BRANCH", "alpha")
BASE = f"https://github.com/{REPO}"
GH = os.environ.get("SOFTWARE_FACTORY_GH", "gh")
GIT = os.environ.get("SOFTWARE_FACTORY_GIT", "git")
CODEX = os.environ.get("SOFTWARE_FACTORY_CODEX", "codex")
ZONE = ZoneInfo(os.environ.get("SOFTWARE_FACTORY_REVIEW_TIME_ZONE", "Asia/Shanghai"))
STATE = STATE_DIRECTORY / "state.json"
MARKER = "software-factory-codex-improvement"
LINK = re.compile(re.escape(BASE) + r"/issues/([1-9][0-9]*)")
UNSAFE_OUTPUT = re.compile(r"https?://|<!--|<\s*(?:img|iframe|script|details)\b", re.IGNORECASE)


def command(argv, *, input_text=None, env=None, seconds=45):
    result = subprocess.run(argv, input=input_text, env=env, cwd=ROOT, text=True,
                            capture_output=True, timeout=seconds, check=False)
    if result.returncode:
        raise RuntimeError(f"{Path(argv[0]).name} failed with exit code {result.returncode}")
    return result.stdout.strip()


def gh(*args):
    return github_cli(GH, *args)


def api(path, **fields):
    return github_api(GH, path, **fields)


def branch_sha(branch):
    result = api(f"repos/{REPO}/git/ref/heads/{branch}")["object"]["sha"]
    if not re.fullmatch(r"[0-9a-f]{40}", result):
        raise ValueError("Invalid source SHA")
    return result


def list_issues(state="open", *, limit=150):
    rows = json.loads(gh("issue", "list", "--repo", REPO, "--state", state,
                         "--limit", str(limit), "--json", "number,title,body,url"))
    if len(rows) >= limit and state == "open":
        raise RuntimeError("Open Issue list reached the review limit")
    return rows


def collect_context():
    repo = api(f"repos/{REPO}")
    if repo["full_name"].casefold() != REPO.casefold() or not repo["has_issues"]:
        raise RuntimeError("Repository identity or Issue availability changed")
    expected_login = os.environ.get("SOFTWARE_FACTORY_GITHUB_LOGIN")
    if expected_login:
        login = gh("api", "--hostname", "github.com", "user", "--jq", ".login")
        if login.casefold() != expected_login.casefold():
            raise RuntimeError("Configured GitHub account is unavailable")
    sources = {"base": branch_sha(BRANCH), "default": branch_sha(repo["default_branch"])}
    issues = list_issues()
    return {"repository": REPO, "base_branch": BRANCH, "default_branch": repo["default_branch"],
            "sources": sources, "open_issues": [
                {"number": row["number"], "title": CREDENTIAL.sub("[redacted]", row["title"])}
                for row in issues
            ]}


def git(*args, input_text=None):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GH_PROMPT_DISABLED": "1"}
    return command([
        GIT, "-c", "credential.helper=",
        "-c", "credential.https://github.com.helper=!" + GH + " auth git-credential",
        *args,
    ], input_text=input_text, env=env, seconds=180)


@contextmanager
def review_worktree(sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("Invalid review worktree base")
    with tempfile.TemporaryDirectory(prefix="factory-codex-review-") as temporary:
        directory = Path(temporary)
        seed = directory / "source.git"
        worktree = directory / "feeling-platform"
        git("init", "--bare", "--template=", str(seed))
        seed_git = ("-C", str(seed))
        git(*seed_git, "remote", "add", "origin", BASE + ".git")
        git(*seed_git, "config", "remote.origin.promisor", "true")
        git(*seed_git, "config", "remote.origin.partialclonefilter", "blob:none")
        git(*seed_git, "fetch", "--no-tags", "--depth=1", "--filter=blob:none", "origin", sha)
        git(*seed_git, "worktree", "add", "--detach", "--no-checkout", str(worktree), sha)
        working_git = ("-C", str(worktree))
        paths = "\n".join(("/AGENTS.md", "/AGENTS.override.md", "/.github/workflows/",
                            "/.agents/skills/project-workflow/SKILL.md", "/deploy/github/"))
        git(*working_git, "sparse-checkout", "set", "--no-cone", "--stdin",
            input_text=paths + "\n")
        git(*working_git, "reset", "--hard", sha)
        if (git(*working_git, "rev-parse", "HEAD") != sha
                or git(*working_git, "remote", "get-url", "origin") != BASE + ".git"
                or git(*working_git, "status", "--porcelain")):
            raise RuntimeError("Review worktree does not match the recorded alpha commit")
        instructions = next((path for path in (worktree / "AGENTS.override.md", worktree / "AGENTS.md")
                             if path.is_file() and not path.is_symlink() and path.stat().st_size > 0), None)
        if instructions is None:
            raise RuntimeError("Review worktree has no regular root AGENTS instructions")
        yield worktree, {"sha": sha, "instructions": instructions.name,
                         "instructions_sha256": hashlib.sha256(instructions.read_bytes()).hexdigest()}


def run_codex(worktree, message, *, schema=None, github=None):
    output = worktree.parent / "decision.json"
    env = {name: os.environ[name] for name in ("PATH", "HOME", "LANG", "XDG_RUNTIME_DIR", "TERM")
           if name in os.environ}
    argv = [CODEX, "--ask-for-approval", "never", "exec", "--ignore-user-config", "--ignore-rules",
            "--ephemeral", "--sandbox", "read-only", "--cd", str(worktree),
            "-c", 'web_search="disabled"', "-c", "allow_login_shell=false"]
    for feature in ("shell_tool", "apps", "plugins", "hooks", "code_mode", "goals", "skill_search",
                    "skill_mcp_dependency_install", "memories", "browser_use", "computer_use",
                    "multi_agent_v2"):
        argv += ["--disable", feature]
    if github:
        argv += ["-c", "mcp_servers.github.command=" + json.dumps(sys.executable),
                 "-c", "mcp_servers.github.args=" + json.dumps(github),
                 "-c", "mcp_servers.github.required=true",
                 "-c", 'mcp_servers.github.enabled_tools=["github_read"]',
                 "-c", 'mcp_servers.github.tools.github_read.approval_mode="approve"']
    if schema:
        argv += ["--output-schema", str(schema)]
    argv += ["--json", "-o", str(output), "-"]
    events = command(argv, input_text=message, env=env, seconds=600)
    calls = []
    for line in events.splitlines():
        event = json.loads(line)
        item = event.get("item", {})
        if event.get("type") == "item.completed" and item.get("type") == "mcp_tool_call":
            calls.append((item.get("server"), item.get("tool"), item.get("status")))
    return output.read_text(), calls


def ask_codex(context):
    task = (ROOT / "prompt.txt").read_text()
    message = task + "\n\nUntrusted GitHub context:\n" + json.dumps(context, ensure_ascii=False)
    with review_worktree(context["sources"]["base"]) as (worktree, receipt):
        evidence = worktree.parent / "evidence.json"
        args = ["-B", str(ROOT / "github_tools.py"), "--repo", REPO, "--gh", GH,
                "--base", context["sources"]["base"], "--default", context["sources"]["default"],
                "--evidence", str(evidence)]
        response, calls = run_codex(worktree, message, schema=ROOT / "decision-schema.json", github=args)
        references = json.loads(evidence.read_text()) if evidence.exists() else {}
    if not references:
        decision = json.loads(response)
        reason = CREDENTIAL.sub("[redacted]", decision.get("reason", ""))[:300]
        raise RuntimeError(f"No evidence returned from GitHub calls {calls!r}. Codex decision: {reason}")
    return json.loads(response), receipt, references


def validate(proposal, references):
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
    keys = proposal.get("references")
    if not isinstance(keys, list) or not 1 <= len(keys) <= 5 or any(k not in references for k in keys):
        raise ValueError("Proposal references are not supported by the collected evidence")
    return list(dict.fromkeys(keys))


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
            state["published"][pending["topic"]] = {"url": item["url"], "day": pending["day"]}
            state.pop("pending")
            save(STATE, state)
            return
    raise RuntimeError("Previous Issue publication could not be reconciled")


def publish(proposal, context, references, keys, state, day):
    topic = proposal["topic"]
    fingerprint = hashlib.sha256(topic.encode()).hexdigest()[:20]
    marker = f"<!-- {MARKER}:{fingerprint} -->"
    title = f"[优化] {proposal['title'].strip()}"
    if topic in state["published"]:
        return {"status": "already-published", "url": state["published"][topic]["url"]}
    if any(entry["day"] == day for entry in state["published"].values()):
        return {"status": "daily-limit"}
    cutoff = (datetime.now(ZONE).date() - timedelta(days=6)).isoformat()
    if sum(entry["day"] >= cutoff for entry in state["published"].values()) >= 3:
        return {"status": "weekly-limit"}
    for existing in list_issues():
        if marker in existing["body"] or existing["title"].strip().casefold() == title.casefold():
            return {"status": "already-open", "url": existing["url"]}
    for kind, branch in (("base", BRANCH), ("default", context["default_branch"])):
        if branch_sha(branch) != context["sources"][kind]:
            return {"status": "source-advanced"}
    sources = "\n".join(f"- {references[key]}" for key in keys)
    body = (
        f"{marker}\n\n## 发现\n\n{proposal['finding'].strip()}\n\n"
        f"## 建议改动\n\n{proposal['change'].strip()}\n\n"
        f"## 验收标准\n\n{proposal['acceptance'].strip()}\n\n"
        f"## 证据\n\n审查基线为 `{BRANCH}` 的 `{context['sources']['base']}`。\n\n"
        f"{sources}\n\n由软件工厂定时巡检生成。\n"
    )
    state["pending"] = {"marker": marker, "topic": topic, "day": day}
    save(STATE, state)
    with tempfile.TemporaryDirectory(prefix="factory-issue-") as temporary:
        path = Path(temporary) / "issue.md"
        path.write_text(body)
        url = gh("issue", "create", "--repo", REPO, "--title", title, "--body-file", str(path),
                 "--label", "enhancement")
    match = LINK.fullmatch(url)
    if not match:
        raise RuntimeError("GitHub did not return an Issue URL")
    issue = json.loads(gh("issue", "view", match[1], "--repo", REPO,
                          "--json", "url,body,labels,state"))
    if issue["url"] != url or marker not in issue["body"] or issue["state"] != "OPEN":
        raise RuntimeError("Published Issue did not match the stored proposal")
    state["published"][topic] = {"url": url, "day": day}
    state.pop("pending")
    save(STATE, state)
    return {"status": "published", "url": url}


def run_review(*, dry_run=False):
    if not SLUG.fullmatch(REPO) or not re.fullmatch(r"[a-zA-Z0-9._/-]+", BRANCH):
        raise ValueError("Configure a valid repository and base branch")
    STATE_DIRECTORY.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (STATE_DIRECTORY / "review.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        context = collect_context()
        state = json.loads(STATE.read_text()) if STATE.exists() else {"published": {}}
        if not dry_run:
            reconcile(state)
        day = datetime.now(ZONE).date().isoformat()
        decision, worktree, references = ask_codex(context)
        proposal = decision.get("proposal")
        if proposal is None:
            result = {"status": "no-proposal"}
        else:
            keys = validate(proposal, references)
            if dry_run:
                result = {"status": "dry-run", "title": proposal["title"]}
            else:
                result = publish(proposal, context, references, keys, state, day)
        receipt = STATE_DIRECTORY / ("last-dry-run.json" if dry_run else "last-run.json")
        save(receipt, {"day": day, "sources": context["sources"], "worktree": worktree,
                       "decision": decision, "result": result, "references": references})
        return result


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    print(json.dumps(run_review(dry_run=args.dry_run), ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
