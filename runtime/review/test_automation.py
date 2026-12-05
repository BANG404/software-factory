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

    def test_review_skips_previously_reviewed_head_from_legacy_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            sha = "a" * 40
            review.save(root / "last-run.json", {"sources": {"base": sha}, "result": {"status": "published"}})
            with patch.multiple(review, REPO="example/project", STATE_DIRECTORY=root, STATE=root / "state.json"):
                with patch.object(review, "branch_sha", return_value=sha):
                    with patch.object(review, "collect_context") as context:
                        self.assertEqual(review.run_review(), {"status": "unchanged-source", "sha": sha})
                        context.assert_not_called()
            self.assertEqual(json.loads((root / "state.json").read_text())["last_reviewed_sha"], sha)

    def test_only_new_successful_heads_start_codex(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            first, second = "a" * 40, "b" * 40
            with patch.multiple(review, REPO="example/project", STATE_DIRECTORY=root, STATE=root / "state.json"):
                with (patch.object(review, "branch_sha", side_effect=[first, first, second, second, second]),
                      patch.object(review, "collect_context", side_effect=lambda sha: {"sources": {"base": sha}}),
                      patch.object(review, "ask_codex") as codex):
                    decision = ({"proposal": None}, {}, [])
                    codex.side_effect = [decision, RuntimeError("transient"), decision]
                    self.assertEqual(review.run_review(), {"status": "no-proposal"})
                    self.assertEqual(review.run_review()["status"], "unchanged-source")
                    with self.assertRaisesRegex(RuntimeError, "transient"):
                        review.run_review()
                    self.assertEqual(json.loads(review.STATE.read_text())["last_reviewed_sha"], first)
                    self.assertEqual(review.run_review(), {"status": "no-proposal"})
                    self.assertEqual(review.run_review()["status"], "unchanged-source")
                    self.assertEqual(codex.call_count, 3)

    def test_branch_advance_does_not_publish(self):
        sha = "a" * 40
        proposal = {"topic": "workspace-performance", "title": "减少画布加载时间"}
        with (patch.object(review, "branch_sha", return_value="b" * 40),
              patch.object(review, "list_issues", return_value=[]),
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
              patch.object(review, "api", return_value=repo),
              patch.object(review, "list_issues", side_effect=[[], [closed]])):
            context = review.collect_context("a" * 40)
        self.assertEqual(context["closed_issues"], [
            {"number": 199, "title": "较早的提案", "state_reason": "COMPLETED",
             "prior_proposal": closed["body"]},
        ])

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
            proposal = {"topic": "workspace-performance", "title": "减少画布加载时间",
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
