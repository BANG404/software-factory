import base64
from contextlib import asynccontextmanager
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import pr_agent
import pr_review as worker
import review


HEAD, BASE, MERGE = "a" * 40, "b" * 40, "c" * 40
REPO = "example/project"
CHANGE = {"filename": "app/a b.py", "status": "modified", "additions": 1, "deletions": 1,
          "patch": "@@ -2 +2 @@\n-before\n+after"}
PR = {"number": 7, "state": "open", "draft": False, "changed_files": 1, "additions": 1, "deletions": 1,
      "base": {"sha": BASE, "ref": "alpha", "repo": {"full_name": REPO}},
      "head": {"sha": HEAD, "repo": {"full_name": REPO}}}
CLEAN = {"complete": True, "findings": []}


class RemoteReviewTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.key = Ed25519PrivateKey.generate()
        key_path = self.root / "fixture.pem"
        key_path.write_bytes(self.key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                                     serialization.NoEncryption()))
        self.enterContext(patch.dict(os.environ, SOFTWARE_FACTORY_PR_KEY=str(key_path),
                                    SOFTWARE_FACTORY_GITHUB_LOGIN="reviewer", SOFTWARE_FACTORY_PR_POLICY="rules.md"))
        self.enterContext(patch.object(worker, "ROOT", self.root))
        self.enterContext(patch.object(review, "REPO", REPO))
        self.enterContext(patch.object(worker, "CHANNELS", ["alpha"]))
        self.enterContext(patch.object(sys, "argv", ["pr_review.py", "--pr", "7", "--publish"]))
        self.posts = []
        self.files = [CHANGE]
        self.gh = self.enterContext(patch.object(review, "gh", side_effect=self.github))

    def github(self, *args):
        self.assertEqual(args[:4], ("api", "--hostname", "github.com", "--method"))
        if args[4] == "POST":
            self.assertEqual(args[5:7], ("repos/example/project/issues/7/comments", "-f"))
            self.posts.append({"id": 3, "body": args[7].removeprefix("body="),
                               "user": {"login": "reviewer"}, "html_url": "review"})
            return '{"id":3}'
        self.assertEqual(args[4], "GET")
        path = args[5].removeprefix("repos/example/project/")
        if path == "issues/comments/3":
            return json.dumps(self.posts[0])
        if path.startswith("contents/"):
            self.assertIn(path, [f"contents/rules.md?ref={BASE}", f"contents/app/a%20b.py?ref={MERGE}",
                                  f"contents/app/a%20b.py?ref={HEAD}"])
            return json.dumps({"encoding": "base64", "type": "file", "content": "cmVtb3Rl"})
        return json.dumps({"pulls/7": PR, "pulls/7/files?per_page=100&page=1": self.files,
                           f"compare/{BASE}...{HEAD}?per_page=1": {"merge_base_commit": {"sha": MERGE}},
                           "issues/7/comments?per_page=100&page=1": self.posts,
                           "user": {"login": "reviewer"}}[path])

    def test_remote_only_review_signs_once_and_recovers_lost_receipt(self):
        async def assess(payload, read):
            self.assertEqual(payload["guidelines"], "remote")
            self.assertEqual(payload["context"]["text"], "1: remote")
            self.assertEqual(read("app/a b.py", "base", 1), "1: remote")
            with self.assertRaises(ValueError):
                read("../query", "head", 1)
            return CLEAN

        with patch.object(worker, "assess", side_effect=assess) as model:
            self.assertEqual(worker.main(), 0)
            next(self.root.rglob("receipt.json")).unlink()
            self.assertEqual(worker.main(), 0)
            self.assertEqual(worker.main(), 0)
            self.assertEqual(model.await_count, 1)
        self.assertEqual(len(self.posts), 1)
        header, text = self.posts[0]["body"].split("\n", 1)
        state, signature = header.removeprefix(worker.MARKER).removesuffix(" -->").split(" ")
        self.key.public_key().verify(base64.b64decode(signature), (state + "\n" + text).encode())
        self.assertEqual(json.loads(state), {**worker.identity(PR), "blocked": False})

    def test_lost_write_response_reconciled_before_repeating_model_or_post(self):
        def disconnect(*args):
            response = self.github(*args)
            if args[4] == "POST":
                raise RuntimeError("lost connection")
            return response

        self.gh.side_effect = disconnect
        with patch.object(worker, "assess", return_value=CLEAN) as model:
            with self.assertRaisesRegex(RuntimeError, "lost connection"):
                worker.main()
            self.assertEqual(worker.main(), 0)
            self.assertEqual(model.await_count, 1)
        self.assertEqual(len(self.posts), 1)

    def test_no_comment_on_moved_head_or_missing_evidence(self):
        with patch.object(worker, "assess", return_value=CLEAN) as model:
            for self.files in ([], [{**CHANGE, "patch": "@@ -2 +2 @@\n-before"}]):
                with self.assertRaises(ValueError):
                    worker.main()
            model.assert_not_called()
        self.files = [CHANGE]
        with patch.object(worker, "assess", return_value={"complete": False, "findings": []}):
            with self.assertRaises(ValueError):
                worker.main()
        with patch.object(worker, "current", side_effect=[PR, PR, RuntimeError("changed")]), \
                patch.object(worker, "assess", return_value=CLEAN):
            with self.assertRaisesRegex(RuntimeError, "changed"):
                worker.main()
        self.assertFalse(self.posts)
        for entry in ({"draft": True}, {"state": "closed"}, {"mergeable": False},
                      {"head": {"repo": None}}, {"head": {"repo": {"full_name": "other/fork"}}}):
            self.assertIsNone(worker.identity({**PR, **entry}))

    def test_pagination_and_findings_on_changed_lines_only(self):
        rows = [{**CHANGE, "filename": str(i)} for i in range(101)]
        with patch.object(worker, "api", side_effect=[rows[:100], rows[100:]]):
            batch, = worker.changes({**PR, "changed_files": 101, "additions": 101, "deletions": 101})
        self.assertEqual(len(batch), 101)
        finding = {"severity": "P1", "description": "This breaks resumption", "path": "100", "line": 2,
                   "side": "base"}
        result = {"complete": True, "findings": [finding]}
        self.assertEqual(worker.validate(result, batch), [finding])
        finding["line"] = 3
        with self.assertRaises(ValueError):
            worker.validate(result, batch)


class IsolatedTurnTest(unittest.IsolatedAsyncioTestCase):
    async def test_only_revision_bound_reader_is_available(self):
        client = AsyncMock()
        client.request.side_effect = [{"thread": {"id": "t", "ephemeral": True}, "sandbox": {"type": "readOnly"}},
                                      {"turn": {"id": "v"}}]
        common = {"threadId": "t", "turnId": "v"}
        client.receive.side_effect = [
            {"method": "item/completed", "params": {**common, "item": {"type": "agentMessage",
                                                                       "text": json.dumps(CLEAN)}}},
            {"method": "turn/completed", "params": {**common, "turn": {"id": "v", "status": "completed"}}},
        ]

        @asynccontextmanager
        async def connect(*_):
            yield client

        with patch.object(pr_agent, "connect", connect), patch.object(review, "shared_socket", return_value="/sock"):
            self.assertEqual(await pr_agent.assess({}, lambda **kwargs: "source"), CLEAN)
        params = client.request.call_args_list[0].args[1]
        self.assertTrue(params["isolatedDynamicTools"])
        self.assertEqual(params["dynamicTools"], [pr_agent.READER])
        self.assertEqual(params["environments"], [])
        with self.assertRaises(ValueError):
            await client.tool_handler({**common, "tool": "shell"})
