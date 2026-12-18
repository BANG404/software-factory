import base64
import hashlib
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
import pr_ci
import pr_review as worker
import review


HEAD, BASE, MERGE = "a" * 40, "b" * 40, "c" * 40
REPO = "example/project"
CHANGE = {"filename": "app/a b.py", "status": "modified", "additions": 1, "deletions": 1,
          "patch": "@@ -2 +2 @@\n-before\n+after"}
PR = {"number": 7, "state": "open", "draft": False, "changed_files": 1, "additions": 1, "deletions": 1,
      "base": {"sha": BASE, "ref": "alpha", "repo": {"full_name": REPO}},
      "head": {"sha": HEAD, "repo": {"full_name": REPO}}}
CLEAN = {"complete": True, "findings": [], "summary": "Read and write contracts agree"}
NEXT = "d" * 40
FINDING = {"path": CHANGE["filename"], "line": 2, "severity": "P1", "side": "head",
           "description": "Reader rejects the new payload"}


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
        self.pr = PR
        self.comparison = {"status": "ahead", "merge_base_commit": {"sha": HEAD},
                           "base_commit": {"sha": HEAD}, "files": [CHANGE]}
        self.gh = self.enterContext(patch.object(review, "gh", side_effect=self.github))

    def github(self, *args):
        self.assertEqual(args[:4], ("api", "--hostname", "github.com", "--method"))
        if args[4] == "POST":
            self.assertEqual(args[5:7], ("repos/example/project/issues/7/comments", "-f"))
            self.posts.append({"id": len(self.posts) + 3, "body": args[7].removeprefix("body="),
                               "user": {"login": "reviewer"}, "html_url": "review"})
            return json.dumps({"id": self.posts[-1]["id"]})
        self.assertEqual(args[4], "GET")
        path = args[5].removeprefix("repos/example/project/")
        if path.startswith("issues/comments/"):
            return json.dumps(self.posts[int(path.split("/")[-1]) - 3])
        if path.startswith("contents/"):
            self.assertIn(path, [f"contents/rules.md?ref={BASE}", f"contents/client.py?ref={HEAD}",
                                  f"contents/app/a%20b.py?ref={MERGE}",
                                  f"contents/app/a%20b.py?ref={HEAD}", f"contents/app/a%20b.py?ref={NEXT}"])
            return json.dumps({"encoding": "base64", "type": "file", "content": "cmVtb3Rl"})
        return json.dumps({"pulls/7": self.pr, "pulls/7/files?per_page=100&page=1": self.files,
                           f"compare/{BASE}...{NEXT}?per_page=1": {"merge_base_commit": {"sha": MERGE}},
                           f"compare/{HEAD}...{NEXT}?per_page=1": self.comparison,
                           f"compare/{BASE}...{HEAD}?per_page=1": {"merge_base_commit": {"sha": MERGE}},
                           "issues/7/comments?per_page=100&page=1": self.posts,
                           "user": {"login": "reviewer"}}[path])

    def ci_fixture(self):
        self.enterContext(patch.dict(os.environ, SOFTWARE_FACTORY_PR_CI="ci.yml"))
        self.pr = {**PR, "head": {**PR["head"], "ref": "codex/example"}}
        self.run_ci = {"id": 501, "event": "pull_request", "path": ".github/workflows/ci.yml",
                       "head_sha": HEAD, "head_branch": "codex/example", "run_number": 12, "run_attempt": 1,
                       "pull_requests": [self.pr], "head_repository": PR["head"]["repo"],
                       "repository": PR["base"]["repo"], "status": "completed", "conclusion": "success"}
        self.jobs = [{"run_id": 501, "run_attempt": 1, "head_sha": HEAD, "name": pr_ci.PROBE,
                      "status": "completed", "conclusion": "success",
                      "steps": [{"name": pr_ci.DEFER, "status": "completed", "conclusion": "success"}]}]
        self.reruns = []
        self.runs = [self.run_ci]
        self.gh.side_effect = self.ci_api

    def ci_api(self, *args):
        path = args[5].removeprefix("repos/example/project/")
        if path.startswith("actions/workflows/ci.yml/runs?"):
            self.assertIn("branch=codex%2Fexample", path)
            return json.dumps({"workflow_runs": self.runs})
        if path == "actions/runs/501/attempts/1/jobs?per_page=100":
            return json.dumps({"jobs": self.jobs, "total_count": len(self.jobs)})
        if path == "actions/runs/501/rerun":
            self.assertEqual(args[4], "POST")
            self.reruns.append(path)
            return "{}"
        return self.github(*args)

    def test_published_review_resumes_only_its_deferred_run_once(self):
        self.ci_fixture()
        self.run_ci["status"] = "in_progress"
        with patch.object(worker, "assess", return_value=CLEAN) as model:
            worker.main()
            self.assertTrue(worker.eligible(worker.identity(self.pr)))
            self.assertFalse(self.reruns)
            self.run_ci["status"] = "completed"
            with patch.object(sys, "argv", ["pr_review.py", "--publish"]), \
                    patch.object(worker, "pages", return_value=[self.pr]):
                self.assertEqual(worker.main(), 0)
                self.assertEqual(worker.main(), 0)
            self.assertEqual(model.await_count, 1)
        self.assertEqual(len(self.posts), 1)
        self.assertEqual(len(self.reruns), 1)
        self.assertFalse(worker.eligible(worker.identity(self.pr)))

    def test_ci_does_not_retry_a_real_failure_or_superseded_run(self):
        self.ci_fixture()
        with patch.object(worker, "assess", return_value=CLEAN):
            self.run_ci["status"] = "in_progress"
            worker.main()
        self.run_ci["status"] = "completed"
        path = next(self.root.rglob(pr_ci.TRIGGER))
        for variation in ({"conclusion": "failure"}, {"conclusion": "cancelled"}):
            review.save(path, {"comment": 3})
            self.runs = [self.run_ci, {**self.run_ci, **variation, "id": 502, "run_number": 13}]
            worker.main()
        for variation in ({"head_sha": NEXT}, {"event": "push"}, {"head_repository": None},
                          {"pull_requests": []}, {"head_branch": "other"}, {"path": "other"}):
            review.save(path, {"comment": 3})
            self.runs = [{**self.run_ci, **variation}]
            worker.main()
        self.runs = [self.run_ci]
        job = self.jobs[0]
        for variation in ({"run_id": 502}, {"head_sha": NEXT}, {"run_attempt": 2}, {"steps": []},
                          {"name": "Verified source"}, {"conclusion": "skipped"}):
            review.save(path, {"comment": 3})
            self.jobs = [{**job, **variation}]
            worker.main()
        self.assertFalse(self.reruns)

    def test_blocked_review_replays_gate_but_ambiguous_rerun_is_not_repeated(self):
        self.ci_fixture()
        def disconnect(*args):
            response = self.ci_api(*args)
            if self.reruns:
                raise RuntimeError("lost response")
            return response
        self.gh.side_effect = disconnect
        with patch.object(worker, "assess", return_value={**CLEAN, "findings": [FINDING]}) as model:
            with self.assertRaisesRegex(RuntimeError, "lost response"):
                worker.main()
            self.gh.side_effect = self.ci_api
            with self.assertRaisesRegex(RuntimeError, "Unconfirmed CI"):
                worker.main()
            self.run_ci["run_attempt"] = 2
            worker.main()
            self.assertEqual(model.await_count, 1)
        self.assertEqual(len(self.reruns), 1)
        self.assertIn('"blocked":true', self.posts[0]["body"])

    def test_delivery_rechecks_live_comment_and_head(self):
        self.ci_fixture()
        self.run_ci["status"] = "queued"
        with patch.object(worker, "assess", return_value=CLEAN):
            worker.main()
        self.run_ci["status"] = "completed"
        self.posts[0]["body"] += "modified"
        with self.assertRaisesRegex(ValueError, "receipt changed"):
            worker.main()
        self.posts[0]["body"] = self.posts[0]["body"][:-8]
        with patch.object(worker, "current", side_effect=[self.pr, RuntimeError("PR changed")]):
            with self.assertRaisesRegex(RuntimeError, "PR changed"):
                worker.main()
        self.assertFalse(self.reruns)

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
        receipt = json.loads(next(self.root.rglob("receipt.json")).read_text())
        self.assertEqual(json.loads(state), {**worker.identity(PR), "blocked": False,
                                             "context": worker.digest(receipt["context"])})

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

    @staticmethod
    def blob(path, text):
        data = text.encode()
        sha = hashlib.sha1(f"blob {len(data)}\0".encode() + data, usedforsecurity=False).hexdigest()
        return {"path": path, "sha": sha, "size": len(data), "type": "file", "encoding": "base64",
                "content": base64.encodebytes(data).decode()}

    def test_omitted_patch_is_reviewed_at_the_merge_base_and_head(self):
        path = CHANGE["filename"]
        before = self.blob(path, "same\nbefore")
        after = self.blob(path, "same\nafter")
        self.files = [{**CHANGE, "patch": None, "sha": after["sha"]}]
        original = worker.contents
        calls = []

        def contents(name, revision):
            if name != path:
                return original(name, revision)
            calls.append(revision)
            return {MERGE: before, HEAD: after}[revision]

        with patch.object(worker, "contents", side_effect=contents), \
                patch.object(worker, "assess", return_value={**CLEAN, "findings": [FINDING]}) as model:
            self.assertEqual(worker.main(), 0)
        self.assertEqual(calls[:2], [MERGE, HEAD])
        recovered = model.call_args.args[0]["changes"][0]["patch"]
        self.assertIn("+after", recovered)
        self.assertEqual(list(worker.changed_lines(recovered)), [("base", 2), ("head", 2)])
        self.assertIn('"blocked":true', self.posts[0]["body"])

    def test_repairs_added_removed_and_renamed_utf8_text_before_redaction(self):
        new = self.blob("new.txt", "例\r\nsk-" + "z" * 20 + "\n")
        old = self.blob("old.txt", "例\r\nbefore\n")
        files = {("old.txt", MERGE): old, ("new.txt", HEAD): new}
        rows = [
            {"filename": "new.txt", "status": "added", "sha": new["sha"], "additions": 2, "deletions": 0},
            {"filename": "old.txt", "status": "removed", "sha": old["sha"], "additions": 0, "deletions": 2},
            {"filename": "new.txt", "previous_filename": "old.txt", "status": "renamed",
             "sha": new["sha"], "patch": "@@ -2 +2 @@\n-before", "additions": 1, "deletions": 1},
        ]
        with patch.object(worker, "contents", side_effect=lambda path, sha: files[(path, sha)]):
            batch, = worker.split_batches(rows, MERGE, HEAD)
        self.assertIn("+[redacted]", batch[0]["patch"])
        self.assertIn("-before", batch[1]["patch"])
        self.assertEqual(list(worker.changed_lines(batch[2]["patch"])), [("base", 2), ("head", 2)])
        self.assertNotIn("z" * 20, json.dumps(batch))

    def test_recovery_rejects_wrong_bytes_metadata_or_diff_totals(self):
        path = CHANGE["filename"]
        row = self.blob(path, "actual\n")
        change = {**CHANGE, "patch": "", "sha": row["sha"], "status": "added", "deletions": 0}
        for invalid in ({"path": "other"}, {"sha": BASE}, {"size": 1}, {"encoding": "none"},
                        {"content": "!!!!"}, {"size": 2**22}, {"type": "symlink"}):
            with patch.object(worker, "contents", return_value={**row, **invalid}), self.assertRaises(ValueError):
                list(worker.split_batches([change], MERGE, HEAD))
        with patch.object(worker, "contents", return_value=row):
            for invalid in ({"sha": MERGE}, {"additions": 5}):
                with self.assertRaises(ValueError):
                    list(worker.split_batches([{**change, **invalid}], MERGE, HEAD))
        binary = self.blob(path, "bad\0data")
        with patch.object(worker, "contents", return_value=binary), self.assertRaises(ValueError):
            list(worker.split_batches([{**change, "sha": binary["sha"]}], MERGE, HEAD))
        with patch.object(worker, "contents") as read, self.assertRaises(ValueError):
            list(worker.split_batches([change]))
        read.assert_not_called()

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

    def baseline(self, result=CLEAN):
        with patch.object(worker, "assess", return_value=result):
            self.assertEqual(worker.main(), 0)
        self.pr = {**PR, "head": {**PR["head"], "sha": NEXT}}
        self.gh.reset_mock()

    def test_incremental_reads_only_compare_and_carries_unresolved_findings(self):
        self.baseline({**CLEAN, "findings": [FINDING]})
        self.files = []  # A full re-review would fail.

        async def assess(payload, read):
            self.assertEqual(payload["diffBase"], HEAD)
            self.assertEqual(payload["mergeBase"], MERGE)
            self.assertEqual(payload["previous"]["findings"][0]["line"], 2)
            self.assertEqual(read(CHANGE["filename"], "base", 1), "1: remote")
            return {**CLEAN, "resolved": []}

        with patch.object(worker, "assess", side_effect=assess):
            self.assertEqual(worker.main(), 0)
        self.assertIn(FINDING["description"], self.posts[1]["body"])
        self.assertIn('"blocked":true', self.posts[1]["body"])
        self.assertFalse(any("/files?" in call.args[5] for call in self.gh.call_args_list))

    def test_incremental_resolution_must_cite_a_real_fix_line(self):
        self.baseline({**CLEAN, "findings": [FINDING]})
        fix = {"index": 0, "side": "head", "line": 4, "path": CHANGE["filename"],
               "reason": "Reader accepts both versions"}
        with patch.object(worker, "assess", return_value={**CLEAN, "resolved": [fix]}):
            with self.assertRaisesRegex(ValueError, "Unsubstantiated"):
                worker.main()
            self.assertEqual(len(self.posts), 1)
            fix["line"] = 2
            self.assertEqual(worker.main(), 0)
        self.assertIn('"blocked":false', self.posts[1]["body"])

    def test_force_push_and_tampered_or_stale_context_require_full_review(self):
        self.baseline()
        receipt = next(self.root.rglob("receipt.json"))
        old = json.loads(receipt.read_text())
        directory = receipt.parent.parent / NEXT
        self.assertIsNone(worker.previous_review(directory, worker.identity(self.pr), HEAD, worker.digest("remote")))
        self.assertIsNone(worker.previous_review(directory, worker.identity(self.pr), MERGE, worker.digest("changed")))
        old["context"]["summary"] = "tampered"
        receipt.write_text(json.dumps(old))
        with patch.object(worker, "assess", return_value=CLEAN) as model:
            self.assertEqual(worker.main(), 0)
            self.assertNotIn("previous", model.call_args.args[0])
        for change in ({"status": "diverged"}, {"merge_base_commit": {"sha": MERGE}},
                       {"files": [CHANGE] * 300}, {"files": [{**CHANGE, "patch": ""}]}):
            with patch.object(worker, "api", return_value={**self.comparison, **change}):
                self.assertIsNone(worker.incremental({"head": HEAD}, worker.identity(self.pr)))

    def test_cross_batch_failure_resumes_from_both_clean_reports_and_blocks_on_new_issue(self):
        rows = list(worker.changes(PR))[0]
        second = [{**rows[0], "path": "client.py"}]
        calls = []

        async def assess(payload, read, patches=None):
            calls.append(payload)
            if patches is None:
                return CLEAN
            self.assertEqual(set(patches), {CHANGE["filename"], "client.py"})
            self.assertEqual(len(payload["batches"]), 2)
            self.assertTrue(all(report["summary"] for report in payload["batches"]))
            if len(calls) == 3:
                return {**CLEAN, "complete": False}
            return {**CLEAN, "findings": [FINDING, FINDING]}

        with patch.object(worker, "changes", return_value=[rows, second]), \
                patch.object(worker, "assess", side_effect=assess):
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                worker.main()
            self.assertFalse(self.posts)
            self.assertEqual(worker.main(), 0)
        self.assertEqual(len(calls), 4)
        self.assertEqual(self.posts[0]["body"].count(FINDING["description"]), 1)
        self.assertIn('"blocked":true', self.posts[0]["body"])

    def test_dependabot_is_admin_managed_even_for_retries_and_explicit_reviews(self):
        bot = {"id": 49699333, "login": "dependabot[bot]", "type": "Bot"}
        self.pr = {**PR, "user": bot}
        with patch.object(worker, "process") as run:
            with self.assertRaisesRegex(ValueError, "Ineligible"):
                worker.main()
            with patch.object(sys, "argv", ["pr_review.py", "--publish"]), \
                    patch.object(worker, "pages", return_value=[self.pr]):
                self.assertEqual(worker.main(), 0)
            run.assert_not_called()
        self.assertIsNotNone(worker.identity({**PR, "head": {**PR["head"], "ref": "dependabot/example"}}))
        with self.assertRaisesRegex(RuntimeError, "PR changed"):
            worker.current(worker.identity(PR))

    def test_automatic_scan_and_explicit_review_share_a_pr_lock(self):
        target = worker.identity(PR)
        self.assertIsNotNone(target)

        with patch.object(sys, "argv", ["pr_review.py", "--publish"]), \
                patch.object(worker, "pages", return_value=[PR, PR]), \
                patch.object(worker, "process") as process:
            def check_lock(*args):
                with patch.object(sys, "argv", ["pr_review.py", "--pr", "7"]):
                    with self.assertRaisesRegex(RuntimeError, "already under review"):
                        worker.main()
            process.side_effect = check_lock
            self.assertEqual(worker.main(), 0)
            process.assert_called_once()

    def test_incomplete_large_batch_resumes_both_parts_and_requires_final_review(self):
        rows = list(worker.changes(PR))[0]
        rows[0]["patch"] += "x" * 101000
        rows.append({**rows[0], "path": "client.py", "patch": CHANGE["patch"]})
        incomplete = {**CLEAN, "complete": False}
        found = {**CLEAN, "findings": [FINDING]}
        with patch.object(worker, "changes", return_value=[rows]), \
                patch.object(worker, "assess", side_effect=[incomplete, found, incomplete, CLEAN, CLEAN]) as model:
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                worker.main()
            self.assertFalse(self.posts)
            self.assertEqual(worker.main(), 0)
        calls = [call.args[0] for call in model.await_args_list]
        self.assertEqual([payload["changes"] for payload in calls[:-1]], [rows, rows[:1], rows[1:], rows[1:]])
        self.assertEqual([p for group in calls[-1]["batches"] for p in group["paths"]],
                         [row["path"] for row in rows])
        self.assertIn(FINDING["description"], self.posts[0]["body"])
        self.assertIn('"blocked":true', self.posts[0]["body"])

    def test_incomplete_findings_never_trigger_a_clean_subdivision(self):
        rows = list(worker.changes(PR))[0]
        rows[0]["patch"] += "x" * 101000
        rows.append({**rows[0], "path": "client.py"})
        result = {**CLEAN, "complete": False, "findings": [FINDING]}
        with patch.object(worker, "changes", return_value=[rows]), \
                patch.object(worker, "assess", return_value=result) as model:
            with self.assertRaisesRegex(ValueError, "Incomplete"):
                worker.main()
            self.assertEqual(model.await_count, 1)
        self.assertFalse(list(self.root.rglob("*.split")))
        self.assertFalse(self.posts)

    def test_cross_batch_review_preserves_batch_findings(self):
        rows = list(worker.changes(PR))[0]
        second = [{**rows[0], "path": "client.py"}]
        with patch.object(worker, "changes", return_value=[rows, second]), \
                patch.object(worker, "assess", side_effect=[{**CLEAN, "findings": [FINDING]}, CLEAN, CLEAN]):
            self.assertEqual(worker.main(), 0)
        self.assertIn('"blocked":true', self.posts[0]["body"])
        self.assertIn(FINDING["description"], self.posts[0]["body"])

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
    async def test_correction_can_only_replace_bad_lines_on_the_same_side(self):
        result = {**CLEAN, "findings": [FINDING, {**FINDING, "line": 3}],
                  "resolved": [{"path": FINDING["path"], "index": 2, "side": "base", "line": 6,
                                "reason": "Accepts both versions"}]}
        patches = {FINDING["path"]: "@@ -4,3 +1,5 @@\n context\n-removed\n+first\n+second\n same\n+last"}
        with patch.object(pr_agent, "run_turn", return_value={"complete": True, "lines": [5, 5]}) as correct:
            result["findings"][1]["line"] = 4
            await pr_agent.verify_references(None, "thread", {}, result, patches)
        self.assertEqual(correct.await_count, 1)
        self.assertEqual(correct.await_args.args[1:4], ("thread", {}, pr_agent.COORDINATES))
        self.assertIn('"allowed": "2-3,5"', correct.await_args.args[-1])
        self.assertNotIn(FINDING["description"], correct.await_args.args[-1])
        self.assertEqual(result["findings"], [FINDING, {**FINDING, "line": 5}])
        self.assertEqual(result["resolved"][0]["line"], 5)

    async def test_unconfirmed_or_invalid_citation_does_not_erase_a_finding(self):
        patches = {FINDING["path"]: CHANGE["patch"]}
        for answer in [{"complete": False, "lines": [2]}, {"complete": True, "lines": []},
                       {"complete": True, "lines": [True]}, {"complete": True, "lines": [99]}]:
            result = {**CLEAN, "findings": [{**FINDING, "line": 1}]}
            with patch.object(pr_agent, "run_turn", return_value=answer) as correct:
                with self.assertRaises(ValueError):
                    await pr_agent.verify_references(None, "thread", {}, result, patches)
                self.assertEqual(correct.await_count, 1)
            self.assertEqual(len(result["findings"]), 1)
        with patch.object(pr_agent, "run_turn") as correct:
            with self.assertRaises(ValueError):
                await pr_agent.verify_references(None, "thread", {}, {**CLEAN, "findings": [FINDING]}, {})
            correct.assert_not_called()

    async def test_one_scoped_followup_uses_the_original_thread_and_immutable_assessment(self):
        client = AsyncMock()
        client.request.side_effect = [
            {"thread": {"id": "t", "ephemeral": True}, "sandbox": {"type": "readOnly"}},
            {"turn": {"id": "a"}}, {"turn": {"id": "b"}},
        ]
        events = []
        for turn, value in [("a", {**CLEAN, "findings": [{**FINDING, "line": 8}]}),
                            ("b", {"complete": True, "lines": [2]})]:
            common = {"threadId": "t", "turnId": turn}
            events.extend([
                {"method": "item/completed", "params": {**common, "item": {"type": "agentMessage",
                                                                           "text": json.dumps(value)}}},
                {"method": "turn/completed", "params": {**common, "turn": {"id": turn, "status": "completed"}}},
            ])
        client.receive.side_effect = events

        @asynccontextmanager
        async def connect(*_):
            yield client

        changes = [{"path": FINDING["path"], "patch": CHANGE["patch"]}]
        with patch.object(pr_agent, "connect", connect), patch.object(review, "shared_socket", return_value="/sock"):
            result = await pr_agent.assess({"changes": changes}, lambda **kwargs: "source")
        turns = [call.args[1] for call in client.request.await_args_list if call.args[0] == "turn/start"]
        self.assertEqual([t["threadId"] for t in turns], ["t", "t"])
        self.assertEqual([t["outputSchema"] for t in turns], [pr_agent.OUTPUT, pr_agent.COORDINATES])
        self.assertEqual(worker.validate(result, changes), [FINDING])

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
