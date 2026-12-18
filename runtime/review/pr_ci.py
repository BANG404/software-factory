"""Deliver a published Alpha receipt to an existing, deferred PR workflow."""

import json
import os
from urllib.parse import urlencode

from pr_baseline import signed
import review


TRIGGER = "ci-trigger.json"
PROBE = "Check Software Factory receipt"
DEFER = "Defer Alpha verification until review publication"


def enqueue(directory, target, comment):
    if target["branch"] == "alpha" and os.getenv("SOFTWARE_FACTORY_PR_CI") == "ci.yml":
        # Write before receipt.json. A crash between the two files reconciles
        # the original comment before attempting delivery.
        review.save(directory / TRIGGER, {"comment": comment["id"]})


def latest(pr, api):
    head = pr["head"]
    query = urlencode({"event": "pull_request", "head_sha": head["sha"],
                       "branch": head["ref"], "per_page": 100})
    runs = api(f"actions/workflows/ci.yml/runs?{query}")["workflow_runs"]

    def matches(run):
        return (run["event"] == "pull_request" and run["path"] == ".github/workflows/ci.yml"
                and run["repository"]["full_name"] == review.REPO
                and (run["head_repository"] or {}).get("full_name") == review.REPO
                and run["head_sha"] == head["sha"] and run["head_branch"] == head["ref"]
                and len(run["pull_requests"]) == 1
                and run["pull_requests"][0]["number"] == pr["number"]
                and run["pull_requests"][0]["base"]["ref"] == "alpha"
                and run["pull_requests"][0]["head"]["sha"] == head["sha"])

    return max(filter(matches, runs), key=lambda r: r["run_number"], default=None)


def deferred(run, api):
    attempt = run["run_attempt"]
    data = api(f"actions/runs/{run['id']}/attempts/{attempt}/jobs?per_page=100")
    jobs = data["jobs"]
    if data["total_count"] != len(jobs) or any(j["name"] == "Verified source" for j in jobs):
        return False
    probes = [j for j in jobs if j["name"] == PROBE]
    if len(probes) != 1:
        return False
    job = probes[0]
    return (job["run_id"] == run["id"] and job["run_attempt"] == attempt
            and job["head_sha"] == run["head_sha"] and job["status"] == "completed"
            and job["conclusion"] == "success" and any(
                step["name"] == DEFER and step["status"] == "completed" and step["conclusion"] == "success"
                for step in job["steps"]))


def deliver(directory, target, api, current):
    path = directory / TRIGGER
    if not path.exists() or target["branch"] != "alpha" or os.getenv("SOFTWARE_FACTORY_PR_CI") != "ci.yml":
        return
    event = json.loads(path.read_text())
    receipt = json.loads((directory / "receipt.json").read_text())
    original = {key: receipt[key] for key in target}
    body = receipt["body"]
    if (any(original[k] != target[k] for k in target if k != "base")
            or signed(original, body.partition("\n")[2], receipt["blocked"], receipt["context"]) != body):
        raise ValueError("Invalid CI delivery receipt")
    pr = current(target)
    run = latest(pr, api)
    if not run:
        # A workflow not yet started will see the published decision on its first read.
        path.unlink()
        return
    claim = [run["id"], run["run_attempt"]]
    if event.get("sending"):
        if event["sending"] == claim:
            raise RuntimeError("Unconfirmed CI rerun. Reconcile the reserved attempt before retrying")
        # A newer attempt supersedes the uncertain request.
        path.unlink()
        return
    if run["status"] != "completed":
        # Publication raced the probe. Let the normal scan retry delivery only.
        print(f"PR #{target['pull']} CI still active, deferring receipt delivery", flush=True)
        return
    if run["conclusion"] != "success" or not deferred(run, api):
        path.unlink()
        return
    comment = api(f"issues/comments/{event['comment']}")
    login = os.environ["SOFTWARE_FACTORY_GITHUB_LOGIN"]
    if (comment["html_url"] != receipt["url"] or comment["user"]["login"] != login
            or comment["body"].replace("\r\n", "\n") != body or review.api("user")["login"] != login):
        raise ValueError("Published CI receipt changed")
    fresh = latest(current(target), api)
    if (not fresh or [fresh["id"], fresh["run_attempt"]] != claim
            or fresh["status"] != "completed" or fresh["conclusion"] != "success"):
        return
    # Rerun the same PR event, including the probe and its dependent gate.
    # A dispatch on a channel ref would not satisfy this head's required check.
    review.save(path, {**event, "sending": claim})
    review.gh("api", "--hostname", "github.com", "--method", "POST",
              f"repos/{review.REPO}/actions/runs/{run['id']}/rerun")
    path.unlink()
    print(f"PR #{target['pull']} resumed CI run {run['id']} after attempt {run['run_attempt']}", flush=True)
