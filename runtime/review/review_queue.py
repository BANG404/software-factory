"""Durable node-local handoff from the Software Factory CronJob to Codex."""

import argparse
from datetime import datetime, timezone
import fcntl
import json
import os
import time
from pathlib import Path
from zoneinfo import ZoneInfo

from review import CHECKS, run_review, save


RETRY_DELAYS = (60, 300, 900)


def enqueue(root, zone, now, check="product"):
    if check not in CHECKS:
        raise ValueError("Unknown review check")
    pending = root / "pending"
    pending.mkdir(mode=0o700, parents=True, exist_ok=True)
    slot = now.astimezone(zone).date().isoformat()
    suffix = "" if check == "product" else f"-{check}"
    name = f"review-{slot}{suffix}.json"
    with (root / "queue.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if any((root / directory / name).exists() for directory in ("pending", "completed", "failed")):
            return False
        temporary = pending / (name + ".tmp")
        temporary.write_text(json.dumps({"slot": slot, "check": check, "queued_at": now.isoformat()}) + "\n")
        temporary.rename(pending / name)
    return True


def run_pending(root):
    # Never hold the producers' queue.lock across an unbounded review.
    with (root / "consumer.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        drain(root)


def drain(root):
    first_failure = None
    while True:
        wake = None
        for path in sorted((root / "pending").glob("review-*.json")):
            if any((root / name / path.name).exists() for name in ("completed", "failed")):
                path.unlink()
                continue
            record = json.loads(path.read_text())
            check = record.setdefault("check", "product")
            due = record.get("retry_at", 0)
            if due > time.time():
                wake = min(wake, due) if wake else due
                continue
            record.pop("retry_at", None)
            failures = record.setdefault("failures", [])
            try:
                record["result"] = run_review(check=check, slot=record["slot"])
                target = root / "completed"
            except Exception as error:
                failures.append({"at": datetime.now(timezone.utc).isoformat(), "error": type(error).__name__})
                if len(failures) <= len(RETRY_DELAYS):
                    due = time.time() + RETRY_DELAYS[len(failures) - 1]
                    record["retry_at"] = due
                    save(path, record)
                    print(f"{check} review retry {len(failures)} after {type(error).__name__}", flush=True)
                    wake = min(wake, due) if wake else due
                    continue
                record["result"] = {"status": "failed", "error": type(error).__name__}
                target = root / "failed"
                if first_failure is None:
                    first_failure = (check, record["slot"], error)
            target.mkdir(mode=0o700, exist_ok=True)
            save(target / path.name, record)
            path.unlink()
            print(f"{check} review {record['slot']} {record['result']['status']}", flush=True)
        if wake is None:
            break
        time.sleep(max(0, wake - time.time()))
    if first_failure:
        check, slot, error = first_failure
        raise RuntimeError(f"Software Factory {check} review for {slot} failed") from error


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("enqueue", "run"))
    parser.add_argument("--check", choices=CHECKS, default="product")
    options = parser.parse_args()
    root = Path(os.environ["SOFTWARE_FACTORY_REVIEW_QUEUE"])
    if not root.is_absolute():
        raise ValueError("Review queue must be an absolute path")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if options.action == "enqueue":
        zone = ZoneInfo(os.environ.get("SOFTWARE_FACTORY_REVIEW_TIME_ZONE", "Asia/Shanghai"))
        queued = enqueue(root, zone, datetime.now(timezone.utc), options.check)
        print("Review queued" if queued else "Review already recorded for this schedule slot")
    else:
        run_pending(root)


if __name__ == "__main__":
    main()
