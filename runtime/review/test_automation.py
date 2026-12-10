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
                outcome = {"observation": "Checked", "proposals": []}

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
                    self.assertEqual(params["input"], [{"type": "text", "text": "Run review"}])
                    return {"turn": {"id": "turn"}}

                client = AsyncMock()
                client.request.side_effect = request
                client.receive.side_effect = [
                    {"method": "item/completed", "params": {"threadId": thread_id, "turnId": "turn",
                        "item": {"type": "agentMessage", "text": json.dumps(outcome)}}},
                    {"method": "turn/completed", "params": {"threadId": thread_id,
                        "turn": {"id": "turn", "status": "completed"}}},
                ]

                @asynccontextmanager
                async def connect(*_):
                    yield client

                with patch("shared_codex.connect", side_effect=connect) as connection:
                    run = review_turn("node", "/socket", checkout, previous, "Review", "Run review", {}, {}, bound.append)
                    if previous == "missing-with-history":
                        with self.assertRaisesRegex(AppServerError, "missing source rollout"):
                            await run
                        self.assertEqual(bound, [])
                    else:
                        self.assertEqual(await run, outcome)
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

    def test_each_check_sends_only_the_review_instructions(self):
        sha = "a" * 40
        worktree = Path("/worktree")
        allocation = Path("/receipt")
        decision = {"observation": "Checked", "proposals": []}
        task = (review.ROOT / "prompt.txt").read_text()

        def bind(thread_id):
            pass

        with (patch.object(review, "review_worktree", return_value=(worktree, allocation, {})) as prepare,
              patch.object(review, "run_codex", return_value=decision) as codex):
            for check in ("product", "skills-docs", "tests"):
                with self.subTest(check=check):
                    review.ask_codex(sha, check, "Review", bind, False)
                    prepare.assert_called_with(sha, check, dry_run=False)
                    codex.assert_called_with(worktree, allocation, f"Run the `{check}` check.\n\n{task}", "Review", bind)

    def test_invalid_reply_is_corrected_once_in_the_same_review_session(self):
        worktree = Path("/worktree")
        allocation = Path("/receipt")
        decision = {"observation": "Checked", "proposals": []}
        invalid = {"observation": "Checked", "proposals": [{"topic": "invalid-title"}]}
        with (patch.object(review, "review_worktree", return_value=(worktree, allocation, {})),
              patch.object(review, "run_codex", side_effect=[invalid, decision]) as codex):
            self.assertEqual(review.ask_codex("a" * 40, "tests", "Review", self.assertIsNotNone, False),
                             (decision, {}, []))
        self.assertEqual([call.args[:2] for call in codex.call_args_list], [(worktree, allocation)] * 2)
        self.assertTrue(codex.call_args.args[2].startswith("Correct the structured review result"))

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

            def check_result(*, check):
                if check == "skills-docs":
                    raise RuntimeError("unavailable")
                return {"status": "no-proposal"}

            with (patch("review_queue.run_review", side_effect=check_result) as run,
                  patch("builtins.print"),
                  self.assertRaisesRegex(RuntimeError, "skills-docs review for 2026-12-04 failed")):
                run_pending(root)
            self.assertCountEqual([call.kwargs["check"] for call in run.call_args_list],
                                  ["product", "skills-docs", "tests"])
            self.assertTrue((root / "failed" / "review-2026-12-04-skills-docs.json").exists())
            self.assertTrue((root / "completed" / "review-2026-12-04-tests.json").exists())
            self.assertTrue((root / "completed" / legacy.name).exists())

    def test_unchanged_head_is_reviewed_and_each_check_keeps_its_own_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sha = "a" * 40
            review.save(root / "last-run.json", {"sources": {"base": sha}, "result": {"status": "published"}})
            decision = {"observation": "Checked", "proposals": []}

            def answer(sha, check, title, bind, dry_run):
                bind(f"thread-{check}")
                return decision, {}, []

            with (patch.multiple(review, REPO="example/project", STATE_DIRECTORY=root, STATE=root / "state.json"),
                  patch.object(review, "branch_sha", return_value=sha),
                  patch.object(review, "verify_publisher"),
                  patch.object(review, "ask_codex", side_effect=answer) as codex):
                self.assertEqual(review.run_review(check="skills-docs"),
                                 {"status": "no-proposal", "proposals": [], "thread_id": "thread-skills-docs"})
                self.assertEqual(review.run_review(check="tests"),
                                 {"status": "no-proposal", "proposals": [], "thread_id": "thread-tests"})
                self.assertEqual([call.args[:2] for call in codex.call_args_list],
                                 [(sha, "skills-docs"), (sha, "tests")])
            for check in ("skills-docs", "tests"):
                receipt = json.loads((root / f"last-run-{check}.json").read_text())
                self.assertEqual(receipt["check"], check)
                self.assertEqual(receipt["thread_id"], f"thread-{check}")
                self.assertEqual(receipt["decision"], decision)

    def test_branch_advance_does_not_publish(self):
        sha = "a" * 40
        proposal = {"topic": "workspace-performance", "title": "减少画布加载时间"}
        with (patch.object(review, "branch_sha", return_value="b" * 40),
              patch.object(review, "list_issues", return_value=[]),
              patch.object(review, "api"),
              patch.object(review, "gh") as gh):
            result = review.publish(proposal, sha, [], {"published": {}}, "2026-12-05", "product")
        self.assertEqual(result, {"status": "source-advanced"})
        gh.assert_not_called()

    def test_publisher_supplies_and_verifies_the_review_label(self):
        url = "https://github.com/example/project/issues/12"
        sha = "a" * 40
        proposal = {"topic": "missing-regression-case", "title": "增加回归测试",
                    "finding": "发现", "change": "建议", "acceptance": "验收"}
        state = {"published": {"old-product-topic": {"url": "https://github.com/example/project/issues/11",
                                                      "day": "2026-12-09"}}}

        def gh(*args):
            if args[:2] == ("issue", "create"):
                self.assertEqual(args[-2:], ("--label", "enhancement,software-factory-review"))
                issue["body"] = Path(args[args.index("--body-file") + 1]).read_text()
                self.assertIn("测试与 CI", issue["body"])
                self.assertEqual(state["pending"]["labels"], ["enhancement", "software-factory-review"])
                return url
            return json.dumps(issue)

        issue = {"url": url, "state": "OPEN", "labels": [{"name": "enhancement"}]}
        with (patch.object(review, "LINK", review.re.compile(r"https://github.com/example/project/issues/([0-9]+)")),
              patch.object(review, "branch_sha", return_value=sha),
              patch.object(review, "list_issues", return_value=[]),
              patch.object(review, "api"), patch.object(review, "save"), patch.object(review, "gh", side_effect=gh)):
            with self.assertRaisesRegex(RuntimeError, "Published Issue did not match"):
                review.publish(proposal, sha, [], state, "2026-12-09", "tests")
            issue["labels"].append({"name": "software-factory-review"})
            with patch.object(review, "list_issues", return_value=[issue]):
                review.reconcile(state)
            self.assertEqual(state["published"][proposal["topic"]]["url"], url)
            self.assertEqual(state["published"][proposal["topic"]]["check"], "tests")
            self.assertNotIn("pending", state)
            self.assertEqual(review.publish(proposal, sha, [], state, "2026-12-09", "tests"),
                             {"status": "already-published", "url": url})

    def test_one_review_publishes_multiple_distinct_issues_and_keeps_receipts(self):
        sha = "a" * 40
        proposals = [
            {"topic": "first-regression", "title": "补充首个回归测试",
             "finding": "发现", "change": "建议", "acceptance": "验收"},
            {"topic": "second-regression", "title": "补充第二个回归测试",
             "finding": "发现", "change": "建议", "acceptance": "验收"},
        ]
        base = "https://github.com/example/project"

        def answer(sha, check, title, bind, dry_run):
            bind("thread-tests")
            return {"observation": "Checked", "proposals": proposals}, {}, [[], []]

        issues = []

        def gh(*args):
            if args[:2] == ("issue", "create"):
                url = f"{base}/issues/{len(issues) + 1}"
                issues.append({"url": url, "state": "OPEN",
                               "title": args[args.index("--title") + 1],
                               "body": Path(args[args.index("--body-file") + 1]).read_text(),
                               "labels": [{"name": name} for name in review.PUBLICATION_LABELS]})
                return url
            return json.dumps(issues[int(args[2]) - 1])

        for advances in (False, True):
            issues.clear()
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                with (patch.multiple(review, REPO="example/project", STATE_DIRECTORY=root,
                                     STATE=root / "state.json", LINK=review.re.compile(base + r"/issues/([0-9]+)")),
                      patch.object(review, "branch_sha", return_value=sha) as tip,
                      patch.object(review, "verify_publisher"),
                      patch.object(review, "ask_codex", side_effect=answer),
                      patch.object(review, "list_issues", side_effect=lambda state="open": issues if state == "open" else []),
                      patch.object(review, "api"),
                      patch.object(review, "gh", side_effect=gh)):
                    preview = review.run_review(check="tests", dry_run=True)
                    self.assertEqual([item["status"] for item in preview["proposals"]], ["dry-run", "dry-run"])
                    self.assertFalse(issues)

                    first_outcome = "published"
                    if advances:
                        tip.side_effect = [sha, sha, "b" * 40]
                        partial = review.run_review(check="tests")
                        self.assertEqual(partial["status"], "source-advanced")
                        self.assertEqual([item["status"] for item in partial["proposals"]],
                                         ["published", "source-advanced"])
                        self.assertEqual(len(issues), 1)
                        tip.side_effect = None
                        first_outcome = "already-published"

                    result = review.run_review(check="tests")
                    self.assertEqual(result["status"], "published")
                    self.assertEqual([item["status"] for item in result["proposals"]], [first_outcome, "published"])
                    self.assertEqual([item["url"] for item in result["proposals"]], [f"{base}/issues/1", f"{base}/issues/2"])
                    self.assertEqual(len(issues), 2)

                state = json.loads((root / "state.json").read_text())
                self.assertEqual(list(state["published"]), ["first-regression", "second-regression"])
                self.assertEqual(len({item["day"] for item in state["published"].values()}), 1)
                receipt = json.loads((root / "last-run-tests.json").read_text())
                self.assertEqual(receipt["result"]["proposals"], result["proposals"])

    def test_closed_issue_prevents_republishing_with_a_different_topic(self):
        closed = {"title": "[优化] 减少画布加载时间", "body": "", "url": "https://github.com/example/project/issues/8"}
        proposal = {"topic": "new-workspace-topic", "title": "减少画布加载时间"}
        with (patch.object(review, "list_issues", side_effect=[[], [closed]]),
              patch.object(review, "gh") as gh):
            result = review.publish(proposal, "a" * 40, [], {"published": {}}, "2026-12-05", "product")
        self.assertEqual(result, {"status": "already-filed", "url": closed["url"]})
        gh.assert_not_called()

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
            proposal = {"topic": "workspace-performance", "title": "减少画布加载时间",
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
