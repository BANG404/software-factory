"""Validate one finding and print a shell-quoted command for the review agent."""

import argparse
import fcntl
import json
import os
import sys
from pathlib import Path


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument("session", type=Path)
    for field in ("topic", "category", "title", "finding", "change", "acceptance",
                  "important", "urgent", "impact", "timing"):
        parser.add_argument("--" + field, required=True)
    parser.add_argument("--reference", dest="references", action="append", required=True)
    args = vars(parser.parse_args())
    session = args.pop("session")
    config = json.loads(session.read_text())
    # The shared daemon does not inherit the queue consumer's environment.
    for key in ("REPOSITORY", "BASE_BRANCH", "GH", "GIT", "GITHUB_LOGIN", "REVIEW_STATE"):
        os.environ["SOFTWARE_FACTORY_" + key] = config[key]
    # Isolated Python excludes the script directory from module search.
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import review

    journal = session.parent / "issues"
    with (journal / "prepare.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        print(review.prepare(args, config, journal))


if __name__ == "__main__":
    main()
