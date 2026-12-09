"""Read project chat history locally and expose only aggregate workflow signals."""

import asyncio
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path
import re

from shared_codex import AppServerError, REVIEW_TITLE_PREFIX, connect


WINDOW_DAYS = 30
CHAT_LIMIT = 12
TURN_LIMIT = 5
FRICTION = re.compile(r"重复|反复|一直|等(?:待|了|着)|卡(?:在|住)|漏[掉做跑]|失败|重试|过时|冲突|缺少|"
                      r"跳过|手工|中断|不一致|没有触发|"
                      r"\b(?:duplicate|retry|stuck|flaky|failed|missing|outdated|conflict|manual)\b", re.I)
WORKFLOW_AREAS = {
    "ci_wait_and_retry": re.compile(r"\b(?:CI|CD|runner|pipeline)\b|流水线|门禁|部署|发布", re.I),
    "issue_and_pr_handoff": re.compile(r"\b(?:PR|Issue|handoff)\b|工单|接单|交接|续接|合并|审批", re.I),
    "worktree_and_tooling": re.compile(r"\b(?:worktree|checkout|dependency)\b|依赖|工具链|分支|本地环境", re.I),
    "verification_and_evidence": re.compile(r"\b(?:test|e2e|coverage|verification)\b|测试|覆盖率|验收|取证", re.I),
    "skills_and_instructions": re.compile(r"\b(?:skill|AGENTS\.md|runbook)\b|指引|文档|操作手册", re.I),
}


def repository_matches(origin, repo):
    if not isinstance(origin, str):
        return False
    origin = origin.casefold().rstrip("/").removesuffix(".git")
    return origin in {f"{prefix}{repo.casefold()}" for prefix in (
        "https://github.com/", "git@github.com:", "ssh://git@github.com/",
    )}


def project_worktrees(project, repo, git):
    if not project.is_absolute():
        return []
    remote = git("-C", str(project), "remote", "get-url", "origin").strip()
    if not repository_matches(remote, repo):
        return []
    listing = git("-C", str(project), "worktree", "list", "--porcelain", "-z")
    return [entry.removeprefix("worktree ") for entry in listing.split("\0")
            if entry.startswith("worktree ") and Path(entry.removeprefix("worktree ")).is_dir()]


def recent_project_chats(threads, worktrees, repo, cutoff):
    return [thread for thread in threads
            if thread.get("cwd") in worktrees and thread.get("updatedAt", 0) >= cutoff
            and not thread.get("ephemeral") and not thread.get("forkedFromId")
            and not (thread.get("name") or "").startswith(REVIEW_TITLE_PREFIX)
            and repository_matches((thread.get("gitInfo") or {}).get("originUrl"), repo)][:CHAT_LIMIT]


def workflow_areas(turns):
    areas = set()
    friction_areas = set()
    for turn in turns:
        if turn.get("status") != "completed":
            continue
        for item in turn.get("items", []):
            if item.get("type") != "userMessage":
                continue
            for content in item.get("content", []):
                if content.get("type") != "text":
                    continue
                text = content["text"]
                matches = {name for name, pattern in WORKFLOW_AREAS.items() if pattern.search(text)}
                areas.update(matches)
                if FRICTION.search(text):
                    friction_areas.update(matches)
    return areas, friction_areas


async def read_history(codex, socket, worktrees, repo, cutoff):
    async with connect(codex, socket) as client:
        page = await client.request("thread/list", {
            "cwd": worktrees, "limit": CHAT_LIMIT * 2, "sortKey": "updated_at",
            "modelProviders": [], "sourceKinds": ["cli", "vscode", "appServer"],
            "useStateDbOnly": True,
        })
        chats = recent_project_chats(page["data"], worktrees, repo, cutoff)
        counts = Counter()
        friction = Counter()
        sampled = 0
        for chat in chats:
            try:
                turns = await client.request("thread/turns/list", {
                    "threadId": chat["id"], "limit": TURN_LIMIT, "itemsView": "summary",
                })
            except AppServerError:
                continue
            sampled += 1
            areas, friction_areas = workflow_areas(turns["data"])
            counts.update(areas)
            friction.update(friction_areas)
        status = "available" if sampled == len(chats) else "partial"
        return {"status": status, "days": WINDOW_DAYS, "chats_sampled": sampled,
                "signals": {area: {"chats": count, "friction_chats": friction[area]}
                            for area, count in sorted(counts.items()) if count >= 2}}


def collect_workflow_history(codex, socket, project, repo, git):
    if not project:
        return {"status": "disabled"}
    root = Path(project)
    cutoff = (datetime.now(timezone.utc) - timedelta(days=WINDOW_DAYS)).timestamp()

    try:
        worktrees = project_worktrees(root, repo, git)
        if not worktrees:
            return {"status": "unavailable"}
        return asyncio.run(asyncio.wait_for(read_history(codex, socket, worktrees, repo, cutoff), timeout=20))
    except (OSError, RuntimeError, ValueError, LookupError, TypeError):
        return {"status": "unavailable"}
