from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch
from subprocess import CompletedProcess
from zoneinfo import ZoneInfo

import review
from review_queue import enqueue, run_pending
from shared_codex import AppServerError, review_turn, turn_settings


class ReviewSessionTest(unittest.IsolatedAsyncioTestCase):
    async def test_first_review_turn_uses_the_thread_creation_connection(self):
        for previous in (None, "empty", "no-rollout", "stored", "missing-with-history"):
            with self.subTest(previous=previous):
                checkout = Path("/review")
                thread_id = previous if previous == "stored" else "new"
                bound = []

                async def request(method, params, on_event=None):
                    thread = {"id": previous, "ephemeral": False, "cwd": str(checkout)}
                    if method == "thread/resume":
                        if previous == "stored":
                            return {"thread": thread}
                        if previous == "no-rollout":
                            raise AppServerError(f"thread/resume: no rollout found for thread id {previous}")
                        raise AppServerError(
                            f"thread/resume: invalid paginated history lineage for {previous}: missing source rollout"
                        )
                    if method == "thread/read":
                        return {"thread": {**thread, "status": {"type": "notLoaded"},
                                           "preview": "Started" if previous == "missing-with-history" else ""}}
                    if method == "thread/start":
                        self.assertEqual(params["historyMode"], "paginated")
                        return {"thread": {**thread, "id": "new"}}
                    self.assertEqual(params["threadId"], thread_id)
                    self.assertEqual(bound, [thread_id])
                    if method == "thread/name/set":
                        return {}
                    self.assertEqual(method, "turn/start")
                    self.assertNotIn("outputSchema", params)
                    self.assertEqual(params["sandboxPolicy"]["writableRoots"], ["/review", "/journal"])
                    self.assertEqual(params["input"], [{"type": "text", "text": "Run review"}])
                    return {"turn": {"id": "turn"}}

                client = AsyncMock()
                client.request.side_effect = request
                client.receive.side_effect = [
                    {"method": "turn/completed", "params": {"threadId": thread_id,
                        "turn": {"id": "turn", "status": "completed"}}},
                ]

                @asynccontextmanager
                async def connect(*_):
                    yield client

                with patch("shared_codex.connect", side_effect=connect) as connection:
                    run = review_turn("node", "/socket", checkout, previous, "Review", "Run review", {}, bound.append, journal="/journal")
                    if previous == "missing-with-history":
                        with self.assertRaisesRegex(AppServerError, "missing source rollout"):
                            await run
                        self.assertEqual(bound, [])
                    else:
                        self.assertIsNone(await run)
                    connection.assert_called_once()
                methods = [call.args[0] for call in client.request.call_args_list]
                self.assertEqual(methods, {
                    None: ["thread/start", "thread/name/set", "turn/start"],
                    "empty": ["thread/resume", "thread/read", "thread/start", "thread/name/set", "turn/start"],
                    "no-rollout": ["thread/resume", "thread/read", "thread/start", "thread/name/set", "turn/start"],
                    "stored": ["thread/resume", "thread/name/set", "turn/start"],
                    "missing-with-history": ["thread/resume", "thread/read"],
                }[previous])


class ReviewAutomationTest(unittest.TestCase):
    def test_review_uses_the_native_binding_and_checks_its_pinned_commit(self):
        with tempfile.TemporaryDirectory() as directory:
            worktree = Path(directory) / "native"
            worktree.mkdir()
            (worktree / "AGENTS.md").write_text("Use project guidance.\n")
            sha = "a" * 40
            config = {"nativeWorktree": {"codexBin": "/codex", "codexHome": "/home/test/.codex"},
                      "sharedDaemonSocket": "/socket"}
            binding = {"status": "starting", "worktree": str(worktree)}

            def allocate_checkout(args, **kwargs):
                path = Path(json.loads(args[3])["receipt"])
                review.save(path, binding)
                return CompletedProcess(args, 0)

            with (patch.object(review, "STATE_DIRECTORY", Path(directory)),
                  patch.object(review, "codex_project", return_value=Path("/project")),
                  patch.object(review, "issue_executor_config", return_value=config),
                  patch.object(review, "git", side_effect=["", sha, "", "", "b" * 40]),
                  patch.object(review.subprocess, "run", side_effect=allocate_checkout) as allocate):
                actual, allocation, receipt = review.review_worktree(sha, "product")
                self.assertEqual((actual, json.loads(allocation.read_text()), receipt["sha"]),
                                 (worktree, binding, sha))
                invocation = allocate.call_args.args[0]
                self.assertTrue(invocation[1].endswith("/issue-relay-native-worktree.js"))
                self.assertEqual(invocation[2], "allocate-on-host")
                self.assertEqual(json.loads(invocation[3])["baseSha"], sha)
                with self.assertRaisesRegex(RuntimeError, "does not match"):
                    review.review_worktree(sha, "product")

    def test_profile_supplies_model_effort_and_explicit_standard_speed(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            (home / "review.config.toml").write_text(
                'model = "gpt-6.2-sol"\nmodel_reasoning_effort = "ultra"\nservice_tier = "default"\n')
            self.assertEqual(turn_settings(home, "review"),
                             {"model": "gpt-6.2-sol", "effort": "ultra", "serviceTier": None})
            self.assertEqual(turn_settings(home, None), {})

    def test_each_review_in_the_same_shanghai_day_is_queued_once(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            zone = ZoneInfo("Asia/Shanghai")
            now = datetime(2026, 12, 3, 18, 0, tzinfo=timezone.utc)
            self.assertTrue(enqueue(root, zone, now))
            self.assertFalse(enqueue(root, zone, now))
            pending = root / "pending" / "review-2026-12-04.json"
            self.assertEqual(json.loads(pending.read_text())["slot"], "2026-12-04")
            completed = root / "completed"
            completed.mkdir()
            pending.rename(completed / pending.name)
            self.assertFalse(enqueue(root, zone, now))
            for check in ("skills-docs", "tests"):
                self.assertTrue(enqueue(root, zone, now, check))
                self.assertFalse(enqueue(root, zone, now, check))
                pending = root / "pending" / f"review-2026-12-04-{check}.json"
                self.assertEqual(json.loads(pending.read_text())["check"], check)

    def test_queue_continues_to_other_reviews_after_failure_and_reads_legacy_requests(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            zone = ZoneInfo("Asia/Shanghai")
            now = datetime(2026, 12, 3, 18, 0, tzinfo=timezone.utc)
            enqueue(root, zone, now, "skills-docs")
            enqueue(root, zone, now, "tests")
            legacy = root / "pending" / "review-2026-12-04.json"
            review.save(legacy, {"slot": "2026-12-04", "queued_at": now.isoformat()})

            def check_result(*, check, slot):
                if check == "skills-docs":
                    raise RuntimeError("unavailable")
                return {"status": "no-proposal"}

            with (patch("review_queue.RETRY_DELAYS", ()),
                  patch("review_queue.run_review", side_effect=check_result) as run,
                  patch("builtins.print"),
                  self.assertRaisesRegex(RuntimeError, "skills-docs review for 2026-12-04 failed")):
                run_pending(root)
            self.assertCountEqual([call.kwargs["check"] for call in run.call_args_list],
                                  ["product", "skills-docs", "tests"])
            self.assertTrue((root / "failed" / "review-2026-12-04-skills-docs.json").exists())
            self.assertTrue((root / "completed" / "review-2026-12-04-tests.json").exists())
            self.assertTrue((root / "completed" / legacy.name).exists())

    def test_pinned_evidence_uses_committed_content_and_rejects_other_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            worktree = Path(directory)
            git = ("-C", directory)
            review.git(*git, "init", "--quiet", "--template=")
            source = worktree / "task-attempt-executor file.py"
            source.write_text("\nfirst = True\nsecond = False\n")
            review.git(*git, "add", source.name)
            review.git(*git, "-c", "user.name=Test", "-c", "user.email=test@example.test",
                       "-c", "commit.gpgsign=false", "commit", "-qm", "Add source")
            sha = review.git(*git, "rev-parse", "HEAD").strip()
            source.write_text("\n" * 10)
            proposal = {"topic": "workspace-performance", "category": "性能", "title": "减少画布加载时间",
                        "important": "yes", "urgent": "no", "impact": "影响画布首次加载", "timing": "可排期处理",
                        "finding": "发现", "change": "建议", "acceptance": "验收",
                        "references": [f"{source.name}#L2-L3"]}
            with patch.object(review, "BASE", "https://github.com/example/project"):
                self.assertEqual(review.validate(proposal, worktree, sha), [
                    f"https://github.com/example/project/blob/{sha}/task-attempt-executor%20file.py#L2-L3",
                ])
                for reference in ("../outside#L1", "missing.py#L1", f"{source.name}#L4", f"sk-{'a' * 20}#L1"):
                    with self.subTest(reference=reference), self.assertRaises(ValueError):
                        review.validate({**proposal, "references": [reference]}, worktree, sha)


if __name__ == "__main__":
    unittest.main()
