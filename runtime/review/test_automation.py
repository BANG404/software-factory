from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo

import review
from review_queue import enqueue


class ReviewAutomationTest(unittest.TestCase):
    def test_same_shanghai_schedule_slot_is_queued_once(self):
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

    def test_unchanged_head_gets_all_checks_on_next_schedule_slot(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sha = "a" * 40
            review.save(root / "last-run.json", {"sources": {"base": sha}, "result": {"status": "published"}})
            checks = dict.fromkeys(review.CHECKS, "Checked")
            context = {"sources": {"base": sha}}
            with (patch.multiple(review, REPO="example/project", STATE_DIRECTORY=root, STATE=root / "state.json"),
                  patch.object(review, "branch_sha", return_value=sha),
                  patch.object(review, "collect_context", return_value=context),
                  patch.object(review, "ask_codex", return_value=({"checks": checks, "proposal": None}, {}, [])) as codex):
                self.assertEqual(review.run_review(), {"status": "no-proposal"})
                self.assertEqual(review.run_review(), {"status": "no-proposal"})
                self.assertEqual(codex.call_count, 2)
            self.assertEqual(json.loads((root / "last-run.json").read_text())["decision"]["checks"], checks)

    def test_branch_advance_does_not_publish(self):
        sha = "a" * 40
        proposal = {"topic": "workspace-performance", "title": "减少画布加载时间"}
        with (patch.object(review, "branch_sha", return_value="b" * 40),
              patch.object(review, "list_issues", return_value=[]),
              patch.object(review, "api"),
              patch.object(review, "gh") as gh):
            result = review.publish(proposal, sha, [], {"published": {}}, "2026-12-05")
        self.assertEqual(result, {"status": "source-advanced"})
        gh.assert_not_called()

    def test_closed_proposals_are_available_as_feedback(self):
        closed = {"number": 199, "title": "较早的提案", "stateReason": "COMPLETED",
                  "body": f"<!-- {review.MARKER}:previous -->\n\n较早的提案内容"}
        repo = {"full_name": "example/project", "has_issues": True, "default_branch": "main"}
        with (patch.object(review, "REPO", "example/project"),
              patch.dict(review.os.environ, {"SOFTWARE_FACTORY_GITHUB_LOGIN": ""}),
              patch.object(review, "api", side_effect=[repo, {"workflow_runs": []}]),
              patch.object(review, "list_issues", side_effect=[[], [closed]])):
            context = review.collect_context("a" * 40)
        self.assertEqual(context["closed_issues"], [
            {"number": 199, "title": "较早的提案", "state_reason": "COMPLETED",
             "prior_proposal": closed["body"]},
        ])

    def test_actions_evidence_is_pinned_and_unavailable_is_distinct_from_empty(self):
        sha = "a" * 40
        result = {"workflow_runs": [
            {"id": 11, "head_sha": sha, "status": "completed", "conclusion": "skipped", "head_branch": "alpha"},
            {"id": 10, "head_sha": "b" * 40, "status": "completed", "conclusion": "success"},
        ]}
        with (patch.object(review, "REPO", "example/project"),
              patch.object(review, "BRANCH", "release/alpha"),
              patch.object(review, "api", side_effect=[result, {"workflow_runs": []}, RuntimeError()]) as api):
            context = review.test_run_context(sha)
            api.assert_called_once_with(
                f"repos/example/project/actions/runs?branch=release%2Falpha&head_sha={sha}&per_page=30")
            self.assertEqual([run["id"] for run in context["runs"]], [11])
            self.assertEqual(context["runs"][0]["conclusion"], "skipped")
            self.assertEqual(review.test_run_context(sha), {"status": "available", "runs": []})
            self.assertEqual(review.test_run_context(sha), {"status": "unavailable", "runs": []})

    def test_publisher_supplies_and_verifies_the_review_label(self):
        url = "https://github.com/example/project/issues/12"
        sha = "a" * 40
        proposal = {"topic": "missing-regression-case", "category": "tests", "title": "增加回归测试",
                    "finding": "发现", "change": "建议", "acceptance": "验收"}
        state = {"published": {}}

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
                review.publish(proposal, sha, [], state, "2026-12-09")
            issue["labels"].append({"name": "software-factory-review"})
            with patch.object(review, "list_issues", return_value=[issue]):
                review.reconcile(state)
            self.assertEqual(state["published"][proposal["topic"]]["url"], url)
            self.assertNotIn("pending", state)

    def test_closed_issue_prevents_republishing_with_a_different_topic(self):
        closed = {"title": "[优化] 减少画布加载时间", "body": "", "url": "https://github.com/example/project/issues/8"}
        proposal = {"topic": "new-workspace-topic", "title": "减少画布加载时间"}
        with (patch.object(review, "list_issues", side_effect=[[], [closed]]),
              patch.object(review, "gh") as gh):
            result = review.publish(proposal, "a" * 40, [], {"published": {}}, "2026-12-05")
        self.assertEqual(result, {"status": "already-filed", "url": closed["url"]})
        gh.assert_not_called()

    def test_pinned_evidence_uses_committed_content_and_rejects_other_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            worktree = Path(directory)
            git = ("-C", directory)
            review.git(*git, "init", "--quiet", "--template=")
            source = worktree / "source file.py"
            source.write_text("\nfirst = True\nsecond = False\n")
            review.git(*git, "add", source.name)
            review.git(*git, "-c", "user.name=Test", "-c", "user.email=test@example.test",
                       "-c", "commit.gpgsign=false", "commit", "-qm", "Add source")
            sha = review.git(*git, "rev-parse", "HEAD").strip()
            source.write_text("\n" * 10)
            proposal = {"topic": "workspace-performance", "category": "product", "title": "减少画布加载时间",
                        "finding": "发现", "change": "建议", "acceptance": "验收",
                        "references": ["source file.py#L2-L3"]}
            with patch.object(review, "BASE", "https://github.com/example/project"):
                self.assertEqual(review.validate(proposal, worktree, sha), [
                    f"https://github.com/example/project/blob/{sha}/source%20file.py#L2-L3",
                ])
                for reference in ("../outside#L1", "missing.py#L1", "source file.py#L4"):
                    with self.subTest(reference=reference), self.assertRaises(ValueError):
                        review.validate({**proposal, "references": [reference]}, worktree, sha)


if __name__ == "__main__":
    unittest.main()
