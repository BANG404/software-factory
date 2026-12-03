"""Repository-scoped, read-only GitHub CLI tools for Codex's review turn."""

import argparse
import base64
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import sys


CREDENTIAL = re.compile(
    r"gh[pousr]_[a-z0-9_]{16,}|github_pat_[a-z0-9_]{16,}|sk-[a-z0-9_-]{16,}|"
    r"-----begin [a-z ]*private key-----.*?-----end [a-z ]*private key-----",
    re.IGNORECASE | re.DOTALL,
)
WORKFLOW = re.compile(r"[A-Za-z0-9_.-]{1,120}\.ya?ml")
SLUG = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
SHA = re.compile(r"[0-9a-f]{40}")


def gh(binary, *args):
    result = subprocess.run(
        [binary, *args], timeout=45, text=True, capture_output=True, check=False,
        env={**os.environ, "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1",
             "GH_NO_UPDATE_NOTIFIER": "1"},
    )
    if result.returncode:
        raise RuntimeError(f"gh {args[0]} failed with exit code {result.returncode}")
    return result.stdout.strip()


def api(binary, path, **fields):
    args = ["api", "--hostname", "github.com", "--method", "GET", path]
    for name, value in fields.items():
        args.extend(("-f", f"{name}={value}"))
    return json.loads(gh(binary, *args))


TOOLS = [{
    "name": "github_read",
    "description": "Use gh CLI to inspect the configured repository. Return evidence IDs for Issue citations.",
    "annotations": {"readOnlyHint": True, "destructiveHint": False},
    "inputSchema": {
        "type": "object",
        "properties": {
            "resource": {"type": "string", "enum": ["workflow_list", "workflow", "runs", "jobs", "issues"]},
            "ref": {"type": "string", "enum": ["base", "default"]},
            "workflow": {"type": "string", "description": "Workflow file name such as ci.yml"},
            "event": {"type": "string", "enum": ["schedule", "push", "pull_request", "workflow_dispatch", "workflow_run"]},
            "run_id": {"type": "integer", "minimum": 1},
            "query": {"type": "string", "description": "Plain words to search for related Issues"},
        },
        "required": ["resource"],
        "additionalProperties": False,
    },
}]


class GitHubTools:
    def __init__(self, args):
        self.args = args
        self.paths = f"repos/{args.repo}"
        self.url = f"https://github.com/{args.repo}"
        self.references = {}
        self.read_count = 0

    def evidence(self, key, url, value):
        self.references[key] = url
        self.args.evidence.write_text(json.dumps(self.references) + "\n")
        cleaned = CREDENTIAL.sub("[redacted]", json.dumps(value, ensure_ascii=False))
        return {"evidence": key, "data": cleaned[:16000]}

    def read(self, input_data):
        self.read_count += 1
        if self.read_count > 18:
            raise ValueError("The review GitHub read limit was reached")
        resource = input_data.get("resource")
        ref = input_data.get("ref", "base")
        refs = {"base": self.args.base, "default": self.args.default}
        if ref not in refs:
            raise ValueError("Unknown ref")
        sha = refs[ref]
        filename = input_data.get("workflow")
        if filename is not None and (not isinstance(filename, str) or not WORKFLOW.fullmatch(filename)):
            raise ValueError("Invalid workflow filename")
        binary = self.args.gh
        if resource in {"workflow_list", "workflow"}:
            path = ".github/workflows"
            if resource == "workflow_list":
                entries = api(binary, f"{self.paths}/contents/{path}", ref=sha)
                return self.evidence(f"{ref}-workflows", f"{self.url}/tree/{sha}/{path}",
                                     sorted(item["name"] for item in entries))
            if not filename:
                raise ValueError("A workflow name is required")
            path = f"{path}/{filename}"
            blob = api(binary, f"{self.paths}/contents/{path}", ref=sha)
            text = base64.b64decode(blob["content"]).decode()
            return self.evidence(f"{ref}-{filename}", f"{self.url}/blob/{sha}/{path}", text)
        if resource == "runs":
            event = input_data.get("event")
            if event is not None and event not in {"schedule", "push", "pull_request", "workflow_dispatch",
                                                    "workflow_run"}:
                raise ValueError("Unsupported Actions event")
            workflow = f"/workflows/{filename}" if filename else ""
            fields = {"per_page": 20}
            if event:
                fields["event"] = event
            rows = api(binary, f"{self.paths}/actions{workflow}/runs", **fields)
            output = [{"id": row["id"], "workflow": row["name"], "event": row["event"],
                       "branch": row["head_branch"], "status": row["status"],
                       "conclusion": row["conclusion"], "attempt": row["run_attempt"],
                       "created": row["created_at"], "started": row["run_started_at"],
                       "updated": row["updated_at"]} for row in rows["workflow_runs"]]
            for row in output:
                self.references[f"run-{int(row['id'])}"] = f"{self.url}/actions/runs/{row['id']}"
            key = f"runs-{filename or 'all'}-{event or 'all'}"
            url = f"{self.url}/actions"
            if filename:
                url += f"/workflows/{filename}"
            if event:
                url += f"?query=event%3A{event}"
            return self.evidence(key, url, {"total": rows["total_count"], "runs": output})
        if resource == "jobs":
            run_id = input_data.get("run_id")
            if type(run_id) is not int or run_id <= 0:
                raise ValueError("Positive numeric run_id is required")
            rows = api(binary, f"{self.paths}/actions/runs/{run_id}/jobs", per_page=30)
            output = [{k: row[k] for k in ("name", "status", "conclusion", "started_at", "completed_at")}
                      for row in rows["jobs"]]
            return self.evidence(f"jobs-{run_id}", f"{self.url}/actions/runs/{run_id}", output)
        if resource == "issues":
            query = input_data.get("query", "")
            if not isinstance(query, str) or len(query) > 100 or not re.fullmatch(
                r"[\w .-]*", query, re.UNICODE
            ):
                raise ValueError("Search for Issues using plain words")
            args = ["issue", "list", "--repo", self.args.repo, "--state", "all",
                    "--limit", "20", "--json", "number,title,state,url"]
            if query:
                args.extend(("--search", query))
            rows = json.loads(gh(binary, *args))
            for row in rows:
                number = int(row["number"])
                self.references[f"issue-{number}"] = f"{self.url}/issues/{number}"
            return self.evidence("issues", f"{self.url}/issues", rows)
        raise ValueError("Unsupported GitHub resource")


def dispatch(tools, message):
    method = message["method"]
    if method == "initialize":
        return {"protocolVersion": message["params"]["protocolVersion"],
                "serverInfo": {"name": "software-factory-github", "version": "1.0"},
                "capabilities": {"tools": {}}}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method == "tools/call" and message["params"]["name"] == "github_read":
        try:
            result = tools.read(message["params"]["arguments"])
            return {"content": [{"type": "text", "text": json.dumps(result, ensure_ascii=False)}]}
        except (KeyError, TypeError, ValueError, RuntimeError, subprocess.TimeoutExpired) as error:
            return {"isError": True, "content": [{"type": "text", "text": str(error)}]}
    raise ValueError("Unsupported MCP request")


def main():
    parser = argparse.ArgumentParser()
    for field in ("repo", "base", "default", "gh"):
        parser.add_argument(f"--{field}", required=True)
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    if not SLUG.fullmatch(args.repo) or not all(SHA.fullmatch(ref) for ref in (args.base, args.default)):
        raise SystemExit("Invalid repository or pinned commits")
    tools = GitHubTools(args)
    for line in sys.stdin:
        message = json.loads(line)
        if "id" not in message:
            continue
        reply = {"jsonrpc": "2.0", "id": message["id"]}
        try:
            reply["result"] = dispatch(tools, message)
        except (KeyError, TypeError, ValueError):
            reply["error"] = {"code": -32601, "message": "Unsupported request"}
        print(json.dumps(reply, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
