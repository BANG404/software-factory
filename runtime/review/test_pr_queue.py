import threading
import unittest
from unittest.mock import patch

from pr_queue import dispatch


def target(number):
    return {"pull": number, "head": "a" * 40, "branch": "alpha", "base": "b" * 40}


class PrQueueTest(unittest.TestCase):
    def test_all_prs_start_without_waiting_for_any_other_pr(self):
        barrier = threading.Barrier(12, timeout=5)
        seen = []

        def run(pr):
            seen.append(pr["pull"])
            barrier.wait()

        candidates = [target(i) for i in range(1, 13)]
        self.assertEqual(dispatch(lambda: candidates + candidates, run), 0)
        self.assertEqual(sorted(seen), list(range(1, 13)))

    def test_discovers_new_pull_while_first_pull_is_busy(self):
        event = threading.Event()
        scans = []

        def discover():
            scans.append(True)
            return [target(n) for n in range(1, len(scans) + 1)]

        def run(pr):
            if pr["pull"] == 1:
                self.assertTrue(event.wait(5))
            else:
                event.set()

        with patch("pr_queue.monotonic", side_effect=[0, 0, 61, 61, 61] + [61] * 30):
            self.assertEqual(dispatch(discover, run), 0)
        self.assertEqual(len(scans), 2)

    def test_failure_does_not_cancel_other_pulls(self):
        finished = []

        def run(pr):
            if pr["pull"] == 1:
                raise RuntimeError("fixture failure")
            finished.append(pr["pull"])

        self.assertEqual(dispatch(lambda: [target(1), target(2)], run), 1)
        self.assertEqual(finished, [2])
