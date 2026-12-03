"""Durable node-local handoff from the Software Factory CronJob to Codex."""

import argparse
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
from zoneinfo import ZoneInfo


def enqueue(root, zone, now):
    pending = root / "pending"
    pending.mkdir(mode=0o700, parents=True, exist_ok=True)
    slot = now.astimezone(zone).date().isoformat()
    name = f"review-{slot}.json"
    with (root / "queue.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if any((root / directory / name).exists() for directory in ("pending", "completed", "failed")):
            return False
        temporary = pending / (name + ".tmp")
        temporary.write_text(json.dumps({"slot": slot, "queued_at": now.isoformat()}) + "\n")
        temporary.rename(pending / name)
    return True


def run_pending(root):
    from review import run_review, save

    with (root / "queue.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        for path in sorted((root / "pending").glob("review-*.json")):
            if any((root / name / path.name).exists() for name in ("completed", "failed")):
                path.unlink()
                continue
            record = json.loads(path.read_text())
            error = None
            try:
                record["result"] = run_review()
            except Exception as failure:
                record["result"] = {"status": "failed", "error": type(failure).__name__}
                error = failure
            target = root / ("failed" if error else "completed")
            target.mkdir(mode=0o700, exist_ok=True)
            save(target / path.name, record)
            path.unlink()
            print(json.dumps(record, ensure_ascii=False), flush=True)
            if error:
                raise RuntimeError(f"Software Factory review for {record['slot']} failed") from error


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("enqueue", "run"))
    options = parser.parse_args()
    root = Path(os.environ["SOFTWARE_FACTORY_REVIEW_QUEUE"])
    if not root.is_absolute():
        raise ValueError("Review queue must be an absolute path")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if options.action == "enqueue":
        zone = ZoneInfo(os.environ.get("SOFTWARE_FACTORY_REVIEW_TIME_ZONE", "Asia/Shanghai"))
        queued = enqueue(root, zone, datetime.now(timezone.utc))
        print("Review queued" if queued else "Review already recorded for this schedule slot")
    else:
        run_pending(root)


if __name__ == "__main__":
    main()
