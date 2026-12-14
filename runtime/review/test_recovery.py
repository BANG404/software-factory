import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

import review
import review_queue
import shared_codex


class RecoveryTest(unittest.TestCase):
    def test_schedule_survives_restart_and_drains_other_checks_before_backoff(self):
        with tempfile.TemporaryDirectory() as directory, patch("builtins.print"):
            root = Path(directory)
            now = datetime(2026, 12, 14, tzinfo=timezone.utc)
            for check in ["skills-docs", "tests"]:
                review_queue.enqueue(root, timezone.utc, now, check)
            path = root / "pending" / "review-2026-12-14-skills-docs.json"
            done = {"status": "no-proposal"}
            with (patch.object(review_queue, "run_review", side_effect=[OSError(), done]) as run,
                  patch("review_queue.time.time", return_value=100),
                  patch("review_queue.time.sleep", side_effect=InterruptedError),
                  self.assertRaises(InterruptedError)):
                review_queue.run_pending(root)
            self.assertEqual([c.kwargs["check"] for c in run.call_args_list], ["skills-docs", "tests"])
            self.assertEqual(json.loads(path.read_text())["retry_at"], 160)
            self.assertFalse(review_queue.enqueue(root, timezone.utc, now, "skills-docs"))
            clock = [120]

            def advance(delay):
                clock[0] += delay

            with (patch.object(review_queue, "run_review", side_effect=[OSError(), OSError(), done]) as run,
                  patch("review_queue.time.time", side_effect=lambda: clock[0]),
                  patch("review_queue.time.sleep", side_effect=advance) as delay):
                review_queue.run_pending(root)
            self.assertEqual([c.args[0] for c in delay.call_args_list], [40, 300, 900])
            run.assert_called_with(check="skills-docs", slot="2026-12-14")
            receipt = json.loads((root / "completed" / path.name).read_text())
            self.assertEqual(len(receipt["failures"]), 3)
            self.assertEqual(receipt["result"], done)
            self.assertFalse(path.exists())

    def test_unconfirmed_write_blocks_new_publication(self):
        with patch.object(review, "list_issues", return_value=[]), self.assertRaisesRegex(RuntimeError, "reconciled"):
            review.reconcile({"pending": {"marker": "unknown"}})


class TurnRecoveryTest(unittest.IsolatedAsyncioTestCase):
    async def test_resume_pending_or_completed_without_starting_another_turn(self):
        for status in ["completed", "inProgress", "failed"]:
            with self.subTest(status=status):
                client = AsyncMock()
                item = {"type": "agentMessage", "text": "ignored progress"}
                thread = {"cwd": "/project", "ephemeral": False, "id": "session",
                          "turns": [{"id": "turn", "status": status, "items": [item]}]}
                client.request.return_value = {"thread": thread}
                client.receive.side_effect = [
                    {"method": "item/completed", "params": {"threadId": "session", "turnId": "turn", "item": item}},
                    {"method": "turn/completed", "params": {"threadId": "session",
                                                            "turn": {"id": "turn", "status": "completed"}}},
                ]

                @asynccontextmanager
                async def connect(*args):
                    yield client

                remembered = []
                with patch.object(shared_codex, "connect", side_effect=connect):
                    run = shared_codex.review_turn("node", "/sock", "/project", "session", "check", "input",
                                                   {}, lambda _: None, journal="/journal", pending="turn", remember=remembered.append)
                    if status == "failed":
                        with self.assertRaises(shared_codex.AppServerError):
                            await run
                    else:
                        self.assertIsNone(await run)
                self.assertEqual(remembered, [None])
                self.assertEqual([c.args[0] for c in client.request.call_args_list],
                                 ["thread/resume", "thread/name/set", "thread/read"])

    async def test_disconnect_preserves_turn_id_without_deadline_or_interrupt(self):
        client = AsyncMock()
        client.request.side_effect = [{"thread": {"cwd": "/project", "ephemeral": False, "id": "session"}},
                                      {}, {"turn": {"id": "turn"}}]
        client.receive.side_effect = shared_codex.AppServerError("disconnect")

        @asynccontextmanager
        async def connect(*args):
            yield client

        saved = []
        with (patch.object(shared_codex, "connect", side_effect=connect),
              patch("shared_codex.asyncio.wait_for", wraps=asyncio.wait_for) as wait,
              self.assertRaisesRegex(shared_codex.AppServerError, "disconnect")):
            await shared_codex.review_turn("node", "/sock", "/project", None, "check", "input",
                                           {}, lambda _: None, journal="/journal", remember=saved.append)
        self.assertEqual(saved, ["turn"])
        self.assertEqual(wait.call_count, 2)  # Handshake and naming only.
        self.assertEqual([c.args[0] for c in client.request.call_args_list],
                         ["thread/start", "thread/name/set", "turn/start"])
