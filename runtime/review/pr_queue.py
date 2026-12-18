"""Dispatch independent PRs without a worker pool or a host resource gate."""

from queue import Empty, Queue
from threading import Thread
from time import monotonic


def dispatch(discover, run):
    """One worker per PR. Re-scan for arrivals while long reviews are active."""
    completed = Queue()
    active = {}
    attempted = set()
    failures = set()

    def execute(target):
        try:
            run(target)
        except Exception as error:
            completed.put((target["pull"], error))
        else:
            completed.put((target["pull"], None))

    next_scan, delay = 0, 60
    try:
        while True:
            if monotonic() >= next_scan:
                try:
                    candidates = discover()
                except Exception:
                    if not active:
                        raise
                    delay = min(900, delay * 2)
                    print(f"PR discovery failed, retrying in {delay}s", flush=True)
                else:
                    delay = 60
                    for target in candidates:
                        number = target["pull"]
                        key = (number, target["branch"], target["base"], target["head"])
                        if number in active or key in attempted:
                            continue
                        worker = Thread(target=execute, args=(target,), name=f"pr-{number}")
                        worker.start()
                        active[number] = worker
                        attempted.add(key)
                next_scan = monotonic() + delay
            if not active:
                return int(bool(failures))
            try:
                number, error = completed.get(timeout=max(0, next_scan - monotonic()))
            except Empty:
                continue
            active.pop(number).join()
            if error is None:
                failures.discard(number)
            else:
                failures.add(number)
                reason = str(error)[:160] if type(error) in (RuntimeError, ValueError) else type(error).__name__
                print(f"PR #{number} failed: {reason}", flush=True)
    finally:
        for worker in active.values():
            worker.join()
