"""Local JSON-RPC client for the Codex daemon shared with IssueRelay."""

import asyncio
from contextlib import asynccontextmanager, suppress
import json
from pathlib import Path
import tomllib


REVIEW_TITLE_PREFIX = "Software Factory · "


class AppServerError(RuntimeError):
    pass


class AppServer:
    def __init__(self, process):
        self.process = process
        self.counter = 0
        self.tool_handler = None

    async def send(self, payload):
        self.process.stdin.write(json.dumps(payload).encode() + b"\n")
        await self.process.stdin.drain()

    async def receive(self):
        while line := await self.process.stdout.readline():
            message = json.loads(line)
            if "id" in message and "method" in message:
                if self.tool_handler and message["method"] == "item/tool/call":
                    result = await self.tool_handler(message["params"])
                    await self.send({"id": message["id"], "result": result})
                    continue
                await self.send({"id": message["id"], "error": {"code": -32601, "message": "Review client is noninteractive"}})
                continue
            return message
        raise AppServerError("Shared Codex connection closed")

    async def request(self, method, params, on_event=None):
        self.counter += 1
        request_id = self.counter
        await self.send({"id": request_id, "method": method, "params": params})
        while True:
            message = await self.receive()
            if message.get("id") == request_id:
                if "error" in message:
                    raise AppServerError(f"{method}: {message['error'].get('message', 'request failed')}")
                return message["result"]
            if on_event is not None:
                on_event(message)


@asynccontextmanager
async def connect(node, socket):
    if not Path(socket).is_absolute():
        raise ValueError("Configure an absolute shared Codex socket")
    process = await asyncio.create_subprocess_exec(
        node, str(Path(__file__).with_name("shared_codex_socket.mjs")), socket,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, limit=16 * 1024 * 1024,
    )
    try:
        client = AppServer(process)
        await asyncio.wait_for(client.request("initialize", {
            "clientInfo": {"name": "software_factory_review", "version": "1"},
            "capabilities": {"experimentalApi": True},
        }), timeout=15)
        await client.send({"method": "initialized"})
        yield client
    finally:
        if process.returncode is None:
            with suppress(ProcessLookupError):
                process.terminate()
        await process.communicate()


def turn_settings(home, profile):
    if not profile:
        return {}
    if Path(profile).name != profile or profile in (".", ".."):
        raise ValueError("Configure a local Codex profile name")
    config = tomllib.loads((home / f"{profile}.config.toml").read_text())
    settings = {key: config[name] for key, name in (
        ("model", "model"), ("effort", "model_reasoning_effort"), ("serviceTier", "service_tier"),
    ) if name in config}
    if settings.get("serviceTier") == "default":
        settings["serviceTier"] = None
    return settings


def verify_thread(thread, checkout, thread_id=None):
    if (thread["ephemeral"] or thread["cwd"] != str(checkout)
            or (thread_id is not None and thread["id"] != thread_id)):
        raise AppServerError("Shared Codex returned a different native review session")


async def open_review_thread(client, checkout, thread_id, pending=None):
    if thread_id:
        try:
            response = await asyncio.wait_for(client.request("thread/resume", {
                "threadId": thread_id, "cwd": str(checkout), "excludeTurns": True,
            }), timeout=15)
        except AppServerError as error:
            missing_history = (
                f"thread/resume: invalid paginated history lineage for {thread_id}: missing source rollout",
                f"thread/resume: no rollout found for thread id {thread_id}",
            )
            if str(error) not in missing_history:
                raise
            stored = await asyncio.wait_for(client.request("thread/read", {
                "threadId": thread_id, "includeTurns": False,
            }), timeout=15)
            thread = stored["thread"]
            verify_thread(thread, checkout, thread_id)
            if thread.get("preview") != "" or thread["status"]["type"] != "notLoaded":
                raise error
        else:
            verify_thread(response["thread"], checkout, thread_id)
            if response["thread"].get("status", {}).get("type") == "active" and not pending:
                raise AppServerError("Review session already has an unbound active turn")
            return thread_id

    # The first turn materializes the history, so keep the creating connection open.
    response = await asyncio.wait_for(client.request("thread/start", {
        "cwd": str(checkout), "ephemeral": False, "historyMode": "paginated",
    }), timeout=15)
    thread = response["thread"]
    verify_thread(thread, checkout)
    return thread["id"]


async def review_turn(node, socket, checkout, thread_id, title, prompt, settings, bind,
                      *, journal, pending=None, remember=None):
    async with connect(node, socket) as client:
        original = thread_id
        thread_id = await open_review_thread(client, checkout, thread_id, pending)
        if pending and thread_id != original:
            raise AppServerError("Pending review lost its original session")
        bind(thread_id)
        await asyncio.wait_for(client.request("thread/name/set", {
            "threadId": thread_id, "name": REVIEW_TITLE_PREFIX + title,
        }), timeout=15)
        turn_id = pending
        completed = None

        def observe(event):
            nonlocal turn_id, completed
            params = event.get("params") or {}
            if params.get("threadId") != thread_id:
                return
            kind = event.get("method")
            turn = params.get("turn") or {}
            if kind == "turn/started" and turn_id is None:
                turn_id = turn["id"]
            if not turn_id or (params.get("turnId") or turn.get("id")) != turn_id:
                return
            if kind == "turn/completed":
                completed = turn["status"]

        if pending:
            # Resume the subscription first, then reconcile completion during a disconnect.
            snapshot = await client.request("thread/read", {
                "threadId": thread_id, "includeTurns": True,
            }, on_event=observe)
            thread = snapshot["thread"]
            verify_thread(thread, checkout, thread_id)
            if not thread["turns"] or thread["turns"][-1]["id"] != pending:
                raise AppServerError("Expected the original review turn at the end of the session")
            turn = thread["turns"][-1]
            if turn["status"] != "inProgress":
                completed = turn["status"]
        else:
            response = await client.request("turn/start", {
                **settings, "threadId": thread_id, "cwd": str(checkout), "approvalPolicy": "never",
                "sandboxPolicy": {"type": "workspaceWrite", "networkAccess": True,
                                  "writableRoots": [str(checkout), str(journal)]},
                "input": [{"type": "text", "text": prompt}],
            }, on_event=observe)
            returned_id = response["turn"]["id"]
            if turn_id and turn_id != returned_id:
                raise AppServerError("Shared Codex returned a different turn")
            turn_id = returned_id
            if remember:
                remember(turn_id)
        while completed is None:
            observe(await client.receive())
        if remember:
            remember(None)
        if completed != "completed":
            raise AppServerError(f"Shared Codex turn ended {completed}")
