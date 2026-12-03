from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from zoneinfo import ZoneInfo

import github_tools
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

    def test_agent_can_read_one_repository_using_only_pinned_refs(self):
        with tempfile.TemporaryDirectory() as directory:
            args = SimpleNamespace(repo="example/project", base="a" * 40, default="b" * 40,
                                   gh="/example/gh", evidence=Path(directory) / "evidence.json")
            with patch.object(github_tools, "api", return_value=[{"name": "ci.yml"}]) as api:
                tools = github_tools.GitHubTools(args)
                read = tools.read({"resource": "workflow_list", "ref": "default"})
                self.assertEqual(read["evidence"], "default-workflows")
                api.assert_called_once_with("/example/gh", "repos/example/project/contents/.github/workflows",
                                            ref="b" * 40)
                for request in ({"resource": "workflow", "workflow": "../secrets.yml"},
                                {"resource": "workflow_list", "ref": "other"},
                                {"resource": "create_issue"},
                                {"resource": "issues", "query": "repo:example/other"}):
                    with self.assertRaises(ValueError):
                        tools.read(request)
                self.assertEqual(api.call_count, 1)
                self.assertEqual(
                    json.loads(args.evidence.read_text()),
                    {"default-workflows": f"https://github.com/example/project/tree/{'b' * 40}/.github/workflows"},
                )


if __name__ == "__main__":
    unittest.main()
