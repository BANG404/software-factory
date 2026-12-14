import json
import os
from pathlib import Path
import re
import shlex
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import review


FAKE_GH = '''#!/usr/bin/python3
import json
from pathlib import Path
import sys

args = sys.argv[1:]
root = Path(__file__).parent
with (root / "calls").open("a") as log:
    print(*args, file=log)
repo = "example/project"
db = root / "github.json"
issues = json.loads(db.read_text())
if args[0] == "api":
    if args[-1] == ".login":
        print("reviewer")
    elif "/git/ref/" in args[-1]:
        print(json.dumps({"object": {"sha": (root / "head").read_text()}}))
    else:
        print(json.dumps({"full_name": repo, "has_issues": True}))
elif args[:2] == ["issue", "list"]:
    state = args[args.index("--state") + 1]
    print(json.dumps([v for v in issues if state == "all" or v["state"].lower() == state]))
elif args[:2] == ["issue", "create"]:
    assert args[args.index("--repo") + 1] == repo
    url = f"https://github.com/{repo}/issues/{len(issues) + 1}"
    issues.append({"url": url, "title": args[args.index("--title") + 1], "state": "OPEN",
                   "body": Path(args[args.index("--body-file") + 1]).read_text(),
                   "author": {"login": "reviewer"},
                   "labels": [{"name": x} for x in args[args.index("--label") + 1].split(",")]})
    db.write_text(json.dumps(issues))
    print(url)
else:
    raise ValueError(args)
'''


class DirectReviewTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name) / "review space"
        root.mkdir()
        self.db = root / "github.json"
        self.db.write_text("[]")
        self.gh = root / "gh"
        self.gh.write_text(FAKE_GH)
        self.gh.chmod(0o700)
        checkout = root / "checkout"
        checkout.mkdir()
        git = ("-C", str(checkout))
        review.git(*git, "init", "--quiet", "--template=")
        (checkout / "example.py").write_text("pass\n")
        review.git(*git, "add", "example.py")
        review.git(*git, "-c", "user.name=Test", "-c", "user.email=test@example.test",
                   "-c", "commit.gpgsign=false", "commit", "-qm", "Add example")
        self.sha = review.git(*git, "rev-parse", "HEAD").strip()
        (root / "head").write_text(self.sha)
        self.allocation = root / "allocation.json"
        review.save(self.allocation, {})
        base = "https://github.com/example/project"
        self.enterContext(patch.dict(os.environ, SOFTWARE_FACTORY_GITHUB_LOGIN="reviewer"))
        self.enterContext(patch.multiple(review, REPO="example/project", BASE=base, GH=str(self.gh),
                                         GIT="git", STATE_DIRECTORY=root, STATE=root / "state.json",
                                         LINK=re.compile(re.escape(base) + r"/issues/([0-9]+)")))
        self.enterContext(patch.object(review, "review_worktree", return_value=(checkout, self.allocation, {})))
        self.codex = self.enterContext(patch.object(review, "run_codex", side_effect=self.agent))
        self.action = lambda: None
        self.complete = True

    def agent(self, checkout, receipt, message, title, bind, journal):
        bind("thread")
        self.prompt = message
        self.preflight = shlex.split(message.split("Preflight: ")[1].splitlines()[0])
        self.action()
        if self.complete:
            subprocess.run(shlex.split(message.split("Completion: ")[1].splitlines()[0]), check=True)

    def prepare(self, topic="first-topic", title="检查第一项", category="测试", **overrides):
        args = self.preflight + ["--topic", topic, "--title", title, "--reference", "example.py#L1",
                                 "--finding", "发现", "--change", "建议", "--acceptance", "验收"]
        if category is not None:
            args.extend(["--category", category])
        assessment = {"important": "yes", "urgent": "no", "impact": "关键回归可能漏检。",
                      "timing": "目前未阻断发布，可排期处理。", **overrides}
        for field, value in assessment.items():
            if value is not None:
                args.extend(["--" + field, value])
        return subprocess.check_output(args, text=True, stderr=subprocess.PIPE).strip()

    def create(self, topic="first-topic", title="检查第一项", category="测试", **assessment):
        before = self.db.read_text()
        command = self.prepare(topic, title, category, **assessment)
        self.assertEqual(self.db.read_text(), before)
        self.assertIn("issue create", command)
        args = shlex.split(command)
        labels = args[args.index("--label") + 1].split(",")
        self.assertEqual(labels[:2], ["enhancement", "software-factory-review"])
        self.assertEqual(len(labels), 3)
        self.assertIn(labels[2], review.QUADRANTS.values())
        # Only the simulated agent executes the emitted command.
        subprocess.run(["/bin/sh", "-c", command], check=True, stdout=subprocess.PIPE)

    def test_quadrants_have_one_filterable_label_and_both_reasons(self):
        cases = [
            ("yes", "yes", "Q1-重要且紧急", "用户编辑丢失。", "每次刷新都可能丢失数据。"),
            ("yes", "no", "Q2-重要不紧急", "交付检查漏测关键依赖。", "有独立复核，可按计划补齐。"),
            ("no", "yes", "Q3-紧急不重要", "示例中的路径有误。", "今天交接前需要更正。"),
            ("no", "no", "Q4-不重要不紧急", "提示文案不统一。", "可以随下次文档更新处理。"),
        ]
        def publish():
            for index, (important, urgent, _, impact, timing) in enumerate(cases):
                self.create(f"scenario-{index}", f"检查项目{index}", important=important, urgent=urgent,
                            impact=impact, timing=timing)
        self.action = publish
        result = review.run_review()
        self.assertEqual([entry["quadrant"] for entry in result["proposals"]], [case[2] for case in cases])
        for issue, (_, _, label, impact, timing) in zip(json.loads(self.db.read_text()), cases, strict=True):
            self.assertEqual([item["name"] for item in issue["labels"]],
                             ["enhancement", "software-factory-review", label])
            for text in (label, impact, timing):
                self.assertIn(text, issue["body"])

    def test_invalid_assessment_never_prepares_a_write(self):
        def check():
            for invalid in ({"important": None}, {"urgent": "maybe"}, {"impact": " "},
                            {"timing": "今天\n另一行"}, {"impact": "影响" * 76}, {"timing": "@someone 今天"}):
                with self.subTest(invalid=invalid), self.assertRaises(subprocess.CalledProcessError):
                    self.prepare(**invalid)
        self.action = check
        self.assertEqual(review.run_review()["status"], "no-proposal")
        self.assertEqual(self.db.read_text(), "[]")

    def test_multiple_issues_and_no_replay(self):
        def publish():
            self.assertIn("gh issue create", self.prompt)
            self.assertIn("gh issue view", self.prompt)
            self.create(title="检查 '引号' 和 $(exit 1)")
            self.create("second-topic", "能力门禁跳过协议回归", "CI")
        self.action = publish
        result = review.run_review(check="tests", slot="2026-12-14")
        self.assertEqual(result["status"], "published")
        self.assertEqual(review.run_review(check="tests", slot="2026-12-14"), result)
        self.codex.assert_called_once()
        self.assertEqual(len(result["proposals"]), 2)
        self.assertEqual(len(json.loads(review.STATE.read_text())["published"]), 2)
        first, second = json.loads(self.db.read_text())
        self.assertEqual(first["title"], "[测试] 检查 '引号' 和 $(exit 1)")
        self.assertEqual(second["title"], "[CI] 能力门禁跳过协议回归")
        self.assertIn(f"/blob/{self.sha}/example.py#L1", first["body"])
        self.assertIn("测试与 CI", first["body"])
        self.action = lambda: self.assertEqual(self.prepare(), "duplicate")
        self.assertEqual(review.run_review()["status"], "already-published")
        self.assertEqual((self.root / "calls").read_text().count("issue create"), 2)

    def test_silent_zero_findings_each_check(self):
        for check in review.CHECKS:
            result = review.run_review(check=check)
            self.assertIn(f"Run the `{check}` check", self.prompt)
            self.assertIn("End the turn silently", self.prompt)
            self.assertIn("--category CATEGORY", self.prompt)
            for field in ("--important", "--urgent", "--impact", "--timing"):
                self.assertIn(field, self.prompt)
            for category in review.CATEGORIES:
                self.assertIn(f"- {category}: ", self.prompt)
            self.assertEqual(result, {"status": "no-proposal", "proposals": [], "thread_id": "thread"})
        self.assertEqual(len(list(self.root.glob("last-run*.json"))), 3)

    def test_preview_never_offers_a_write(self):
        self.action = lambda: self.assertEqual(self.prepare(), "dry-run")
        self.assertEqual(review.run_review(dry_run=True)["status"], "dry-run")
        self.assertNotIn("issue create", self.prompt)
        self.assertIn("DRY RUN", self.prompt)
        self.assertFalse(review.STATE.exists())
        self.assertNotIn("issue create", (self.root / "calls").read_text())

    def test_preflight_rejects_missing_or_invalid_categories_and_prefixed_titles(self):
        def check():
            for category in (None, "优化", "自定义", "[CI]", "测试][CI"):
                with self.subTest(category=category), self.assertRaises(subprocess.CalledProcessError):
                    self.prepare(category=category)
            for title in (" [优化] 检查第一项", "【测试】检查第一项", "[CI] 检查第一项"):
                with self.subTest(title=title), self.assertRaises(subprocess.CalledProcessError):
                    self.prepare(title=title)
            self.assertEqual(self.prepare(category="本地验证"), "dry-run")
        self.action = check
        result = review.run_review(check="tests", dry_run=True)
        self.assertEqual(result["proposals"][0]["title"], "[本地验证] 检查第一项")
        self.assertEqual(result["proposals"][0]["quadrant"], "Q2-重要不紧急")

    def test_same_title_with_different_category_and_topic_is_not_republished(self):
        def check():
            self.create(title="桌面依赖打包检查", category="打包")
            self.assertEqual(self.prepare("another-topic", "桌面依赖打包检查", "CI", urgent="yes"), "duplicate")
        self.action = check
        review.run_review(check="tests")
        self.assertEqual(len(json.loads(self.db.read_text())), 1)
        self.assertNotEqual(review.title_key("[SDK] 桌面依赖打包检查"), review.title_key("桌面依赖打包检查"))

    def test_head_change_and_closed_duplicate(self):
        self.db.write_text(json.dumps([{"title": "[优化] 检查第一项", "body": "", "state": "CLOSED",
                                        "url": "https://github.com/example/project/issues/1"}]))
        def check():
            self.assertEqual(self.prepare(), "duplicate")
            (self.root / "head").write_text("a" * 40)
            self.assertEqual(self.prepare("second-topic", "检查第二项"), "source-advanced")
        self.action = check
        result = review.run_review()
        self.assertEqual(result["status"], "source-advanced")
        self.assertEqual(result["proposals"][0]["status"], "already-filed")
        self.assertNotIn("issue create", (self.root / "calls").read_text())

    def test_unconfirmed_issue_cannot_replay_create(self):
        self.action = self.create
        with patch.object(review, "list_issues", return_value=[]), self.assertRaisesRegex(RuntimeError, "reconcile"):
            review.run_review(slot="2026-12-14")
        original = self.db.read_text()
        labels = json.loads(original)[0]["labels"]
        other = {"name": "Q3-紧急不重要"}
        for field, value in [("labels", []), ("labels", labels[:-1]), ("labels", labels + [other]),
                             ("labels", labels[:-1] + [other]), ("title", "[CI] 检查第一项"),
                             ("body", json.loads(original)[0]["body"] + "changed"),
                             ("author", {"login": "different"}), ("state", "CLOSED")]:
            issues = json.loads(original)
            issues[0][field] = value
            self.db.write_text(json.dumps(issues))
            with self.assertRaisesRegex(RuntimeError, "did not match"):
                review.run_review(slot="2026-12-14")
        self.db.write_text(original)
        self.assertEqual(review.run_review(slot="2026-12-14")["status"], "published")
        self.codex.assert_called_once()

    def test_legacy_journal_does_not_require_relabeling(self):
        issue = {"labels": [{"name": name} for name in review.PUBLICATION_LABELS]}
        self.assertTrue(review.matches_review_labels(issue, {"status": "pending"}))
        self.assertFalse(review.matches_review_labels(issue, {"quadrant": "Q2-重要不紧急"}))

    def test_interrupted_partial_batch_reconciles_before_next_turn(self):
        self.complete = False
        self.action = self.create
        with self.assertRaisesRegex(RuntimeError, "did not complete"):
            review.run_review(slot="2026-12-14")
        def resume():
            self.assertEqual(self.prepare(), "duplicate")
            self.create("second-topic", "检查第二项")
        self.action = resume
        self.complete = True
        result = review.run_review(slot="2026-12-14")
        self.assertEqual([item["status"] for item in result["proposals"]], ["published", "published"])
        self.assertEqual(len(json.loads(self.db.read_text())), 2)
