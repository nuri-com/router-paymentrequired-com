#!/usr/bin/env python3
"""orbd — dispatch bounded tasks into isolated, memoryless Hermes CLI orbs.

An orb = one gVisor container from the pinned orb image: fresh tmpfs HERMES_HOME,
no memory/skills, read-only rootfs, NO network except the gateway below.

Two listeners:
  API      127.0.0.1:8765   behind Caddy for the public; loopback callers are admin.
  Gateway  172.28.0.1:8766  the ONLY thing an orb can reach. It holds the real router
                            key, so the orb gets a per-orb token with a call cap and
                            a pinned model, never the key.

Public requests are recognised by the X-Orb-Public header that Caddy sets; anything
without it came from loopback (root on this box) and is admin.
"""
import asyncio
import json
import os
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import time
import uuid
from pathlib import Path

from aiohttp import ClientSession, ClientTimeout, web

ROOT = Path(os.environ.get("ORBD_ROOT", "/srv/orbd"))
HERE = Path(__file__).resolve().parent
DB = ROOT / "orbd.db"
LOG_DIR = ROOT / "logs"
IMAGE = os.environ.get("ORB_IMAGE", "orb:5")
NETWORK = os.environ.get("ORB_NETWORK", "orb-net")
RUNTIME = os.environ.get("ORB_RUNTIME", "runsc-systrap")
ROUTER_BASE = os.environ.get("ORB_ROUTER_BASE", "https://router.paymentrequired.com/v1/internal")
ROUTER_KEY = os.environ.get("ORB_ROUTER_KEY", "")
ADMIN_KEY = ROUTER_KEY  # the owner's internal bearer; the same string that opens /v1/internal
GW_BIND = os.environ.get("ORB_GW_BIND", "172.28.0.1")
GW_PORT = int(os.environ.get("ORB_GW_PORT", "8766"))
DEFAULT_MODEL = os.environ.get("ORB_DEFAULT_MODEL", "step-5-preview")
MAX_CONCURRENT = int(os.environ.get("ORB_MAX_CONCURRENT", "4"))
MAX_TTL = int(os.environ.get("ORB_MAX_TTL", "3600"))
DEFAULT_TTL = int(os.environ.get("ORB_DEFAULT_TTL", "900"))
ADMIN_CALLS = int(os.environ.get("ORB_ADMIN_CALLS", "500"))  # also Hermes max_turns inside the orb

# Public free-trial policy. Every number is a cost/abuse knob.
PUBLIC_MODELS = [m for m in os.environ.get(
    "ORB_PUBLIC_MODELS", "gemini-3.7-flash-high,gemini-3.5-flash-lite,gpt-5.6-luna").split(",") if m]
PUBLIC_TTL = int(os.environ.get("ORB_PUBLIC_TTL", "300"))
PUBLIC_CALLS = int(os.environ.get("ORB_PUBLIC_CALLS", "40"))
PUBLIC_PER_IP_HOUR = int(os.environ.get("ORB_PUBLIC_PER_IP_HOUR", "3"))
PUBLIC_PER_IP_DAY = int(os.environ.get("ORB_PUBLIC_PER_IP_DAY", "10"))
PUBLIC_GLOBAL_DAY = int(os.environ.get("ORB_PUBLIC_GLOBAL_DAY", "200"))
PUBLIC_QUEUE = int(os.environ.get("ORB_PUBLIC_QUEUE", "20"))
PUBLIC_RUNNING = int(os.environ.get("ORB_PUBLIC_RUNNING", "3"))
PUBLIC_TASK_CHARS = 8000
PUBLIC_BODY_BYTES = 16 * 1024
MAX_TOKENS_CAP = 8192
MAX_TASK_BYTES = 256 * 1024
ALLOWED_FIELDS = {"task", "model", "ttl_s", "files"}
DONE = ("done", "failed", "timeout", "killed")

COLUMNS = {
    "status": "TEXT", "task": "TEXT", "model": "TEXT",
    "created": "REAL", "started": "REAL", "finished": "REAL", "duration_s": "REAL",
    "container": "TEXT", "exit_code": "INTEGER", "output": "TEXT", "error": "TEXT",
    "result_path": "TEXT", "token": "TEXT", "gw_token": "TEXT", "public": "INTEGER DEFAULT 0",
    "ip": "TEXT", "calls": "INTEGER DEFAULT 0", "call_cap": "INTEGER DEFAULT 0", "artifacts": "TEXT",
}


def db():
    c = sqlite3.connect(DB, timeout=30)
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("CREATE TABLE IF NOT EXISTS orbs(id TEXT PRIMARY KEY)")
    have = {r[1] for r in c.execute("PRAGMA table_info(orbs)")}
    for name, typ in COLUMNS.items():
        if name not in have:
            c.execute(f"ALTER TABLE orbs ADD COLUMN {name} {typ}")
    return c


def now():
    return time.time()


def row(oid):
    c = db()
    c.row_factory = sqlite3.Row
    r = c.execute("SELECT * FROM orbs WHERE id=?", (oid,)).fetchone()
    c.close()
    return dict(r) if r else None


def is_admin_bearer(request):
    tok = request.headers.get("Authorization", "")[7:]
    return bool(tok) and secrets.compare_digest(tok, ADMIN_KEY)


def is_public(request):
    return request.headers.get("X-Orb-Public") == "1" and not is_admin_bearer(request)


def client_ip(request):
    return (request.headers.get("X-Real-IP") or request.remote or "?")[:64]


def authorized(request, job):
    """Admin (loopback) sees everything; a public caller needs this orb's own token."""
    if not job:
        return False
    if not is_public(request):
        return True
    tok = request.headers.get("Authorization", "")[7:] or request.query.get("token", "")
    return bool(tok) and secrets.compare_digest(tok, job["token"] or "")


# ---------------------------------------------------------------- orb execution

def spawn(oid, model, task, ttl, workdir, gw_token, max_turns):
    """Run one orb container to completion. Returns (status, output, exit_code, seconds)."""
    log_path = LOG_DIR / f"{oid}.log"
    work_mount = (["-v", f"{workdir}:/work:rw"] if workdir else
                  ["--tmpfs", "/work:rw,noexec,nosuid,size=64m,uid=10001,gid=10001,mode=755"])
    argv = [
        "docker", "run", "--rm", "--network", NETWORK, "--name", oid,
        "--runtime", RUNTIME, "--read-only",
        # a default tmpfs is root:root 0700 and the orb user could not traverse it
        "--tmpfs", "/home/orb:rw,noexec,nosuid,size=256m,uid=10001,gid=10001,mode=755",
        "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m,uid=10001,gid=10001,mode=1777",
        *work_mount, "-w", "/work",
        "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--pids-limit", "256", "--memory", "512m", "--cpus", "1",
        "--ulimit", "fsize=67108864:67108864", "--ulimit", "nofile=256:256",
        "-e", f"ORB_MODEL={model}", "-e", f"ORB_MAX_TURNS={max_turns}",
        "-e", f"ORB_ROUTER_BASE=http://{GW_BIND}:{GW_PORT}/v1",
        "-e", "ORB_ROUTER_KEY",  # the per-orb gateway token, inherited from env, not argv
        IMAGE, task,
    ]
    t0 = now()
    code = None
    try:
        with open(log_path, "w") as log:
            p = subprocess.run(argv, stdout=log, stderr=subprocess.STDOUT, timeout=ttl,
                               env={**os.environ, "ORB_ROUTER_KEY": gw_token})
        code = p.returncode
        status = "done" if code == 0 else "failed"
        if status == "done" and not log_path.read_text(errors="replace").strip():
            status = "failed"  # hermes exits 0 with empty stdout on auth/provider failure
    except subprocess.TimeoutExpired:
        subprocess.run(["docker", "rm", "-f", oid], capture_output=True, timeout=60)
        status = "timeout"
    except Exception as e:
        with open(log_path, "a") as log:
            log.write(f"\norbd: spawn failed: {e}\n")
        status = "failed"
    out = log_path.read_text(errors="replace") if log_path.exists() else ""
    return status, out, code, round(now() - t0, 2)


def safe_name(s):
    return re.sub(r"[^a-zA-Z0-9._-]", "_", s)[:64]


def make_workdir(oid, files):
    """Admin-only input files. Public orbs get a size-capped tmpfs /work instead."""
    wd = ROOT / "run" / oid / "work"
    wd.mkdir(parents=True, exist_ok=True)
    os.chown(wd, 10001, 10001)
    for f in files:
        name = safe_name(Path(str(f.get("path", ""))).name)
        if name and name not in (".", ".."):
            (wd / name).write_text(str(f.get("content", "")))
            os.chown(wd / name, 10001, 10001)
    return str(wd)


def collect_artifacts(workdir):
    """Small text files an admin orb left in /work, returned with the result."""
    out, total = {}, 0
    for p in sorted(Path(workdir).rglob("*")):
        if not p.is_file() or len(out) >= 20 or any(part.startswith(".") for part in p.relative_to(workdir).parts):
            continue
        try:
            text = p.read_text()
        except Exception:
            continue  # binary or unreadable
        if len(text) <= 100_000 and total + len(text) <= 500_000:
            out[str(p.relative_to(workdir))] = text
            total += len(text)
    return out


async def run_one(oid):
    job = row(oid)
    if not job:
        return
    workdir = None
    try:
        files = json.loads((ROOT / "run" / oid / "files.json").read_text())
        if files or not job["public"]:
            workdir = make_workdir(oid, files)
    except Exception:
        pass
    try:
        ttl = min(int((ROOT / "run" / oid / "ttl.txt").read_text()), MAX_TTL)
    except Exception:
        ttl = DEFAULT_TTL
    try:
        status, out, code, dur = await asyncio.to_thread(
            spawn, oid, job["model"], job["task"], ttl, workdir, job["gw_token"], job["call_cap"])
        artifacts = json.dumps(collect_artifacts(workdir)) if workdir else None
    except Exception as e:
        status, out, code, dur = "failed", f"orbd: {e}", None, 0
        artifacts = None
    c = db()
    # a DELETE may have marked it killed meanwhile; never overwrite that
    c.execute("UPDATE orbs SET status=?, finished=?, duration_s=?, exit_code=?, output=?, artifacts=?, gw_token=NULL "
              "WHERE id=? AND status='running'", (status, now(), dur, code, out[:200000], artifacts, oid))
    c.commit()
    c.close()
    shutil.rmtree(ROOT / "run" / oid, ignore_errors=True)


async def worker(app):
    live = set()
    while True:
        try:
            live = {t for t in live if not t.done()}
            if len(live) >= MAX_CONCURRENT:
                await asyncio.sleep(1)
                continue
            c = db()
            r = c.execute(
                "SELECT id FROM orbs WHERE status='queued' AND (public=0 OR "
                "(SELECT COUNT(*) FROM orbs WHERE status='running' AND public=1) < ?) "
                "ORDER BY created LIMIT 1", (PUBLIC_RUNNING,)).fetchone()
            if r:
                c.execute("UPDATE orbs SET status='running', started=? WHERE id=?", (now(), r[0]))
                c.commit()
            c.close()
            if not r:
                await asyncio.sleep(1)
                continue
            live.add(asyncio.create_task(run_one(r[0])))
        except Exception as e:
            print(f"worker error: {e}", file=sys.stderr, flush=True)
            await asyncio.sleep(5)


# ------------------------------------------------------------------ public API

async def create(request):
    public = is_public(request)
    if public and (request.content_length or 0) > PUBLIC_BODY_BYTES:
        raise web.HTTPRequestEntityTooLarge(max_size=PUBLIC_BODY_BYTES, actual_size=request.content_length or 0)
    try:
        body = await request.json()
    except Exception:
        raise web.HTTPBadRequest(text="JSON body required")
    if not isinstance(body, dict) or len(json.dumps(body)) > MAX_TASK_BYTES:
        raise web.HTTPBadRequest(text="invalid body")
    unknown = set(body) - ALLOWED_FIELDS
    if unknown:
        raise web.HTTPBadRequest(text=f"unknown fields: {sorted(unknown)}")
    task = body.get("task").strip() if isinstance(body.get("task"), str) else ""
    if not task:
        raise web.HTTPBadRequest(text="task (string) is required")
    ip = client_ip(request) if public else "admin"
    if public:
        if len(task) > PUBLIC_TASK_CHARS:
            raise web.HTTPBadRequest(text=f"task longer than {PUBLIC_TASK_CHARS} characters")
        if body.get("files"):
            raise web.HTTPBadRequest(text="files are not available in the public trial")
        model = body.get("model") or PUBLIC_MODELS[0]
        if model not in PUBLIC_MODELS:
            raise web.HTTPBadRequest(text=f"model must be one of {PUBLIC_MODELS}")
        ttl = min(int(body.get("ttl_s") or PUBLIC_TTL), PUBLIC_TTL)
        cap = PUBLIC_CALLS
        c = db()
        hour = c.execute("SELECT COUNT(*) FROM orbs WHERE public=1 AND ip=? AND created>?", (ip, now() - 3600)).fetchone()[0]
        day = c.execute("SELECT COUNT(*) FROM orbs WHERE public=1 AND ip=? AND created>?", (ip, now() - 86400)).fetchone()[0]
        gday = c.execute("SELECT COUNT(*) FROM orbs WHERE public=1 AND created>?", (now() - 86400,)).fetchone()[0]
        queued = c.execute("SELECT COUNT(*) FROM orbs WHERE public=1 AND status='queued'").fetchone()[0]
        c.close()
        why = (f"limit: {PUBLIC_PER_IP_HOUR} orbs per hour per visitor" if hour >= PUBLIC_PER_IP_HOUR else
               f"limit: {PUBLIC_PER_IP_DAY} orbs per day per visitor" if day >= PUBLIC_PER_IP_DAY else
               "the free trial is at its daily capacity, try again tomorrow" if gday >= PUBLIC_GLOBAL_DAY else
               "the queue is full, try again in a minute" if queued >= PUBLIC_QUEUE else None)
        if why:
            raise web.HTTPTooManyRequests(text=why, headers={"Retry-After": "600"})
    else:
        model = body.get("model") or DEFAULT_MODEL
        ttl = min(int(body.get("ttl_s") or DEFAULT_TTL), MAX_TTL)
        cap = ADMIN_CALLS
    oid = "orb-" + uuid.uuid4().hex[:12]
    token = secrets.token_urlsafe(24)
    c = db()
    c.execute("INSERT INTO orbs(id,status,task,model,created,token,gw_token,public,ip,calls,call_cap) "
              "VALUES(?,?,?,?,?,?,?,?,?,0,?)",
              (oid, "queued", task, model, now(), token, secrets.token_urlsafe(24), 1 if public else 0, ip, cap))
    c.commit()
    c.close()
    (ROOT / "run" / oid).mkdir(parents=True, exist_ok=True)
    (ROOT / "run" / oid / "files.json").write_text(json.dumps(body.get("files") or []))
    (ROOT / "run" / oid / "ttl.txt").write_text(str(ttl))
    return web.json_response({"orb_id": oid, "token": token, "status": "queued", "model": model, "ttl_s": ttl})


async def status(request):
    job = row(request.match_info["id"])
    if not authorized(request, job):
        raise web.HTTPNotFound()
    tail = ""
    lp = LOG_DIR / f"{job['id']}.log"
    if lp.exists():
        tail = "\n".join(lp.read_text(errors="replace").splitlines()[-40:])
    return web.json_response({k: job[k] for k in ("id", "status", "model", "created", "started", "finished",
                                                  "duration_s", "exit_code", "calls")} | {"log_tail": tail})


async def result(request):
    job = row(request.match_info["id"])
    if not authorized(request, job):
        raise web.HTTPNotFound()
    if job["status"] not in DONE:
        raise web.HTTPConflict(text=f"orb {job['status']}, not finished")
    return web.json_response({"orb_id": job["id"], "status": job["status"], "model": job["model"],
                              "duration_s": job["duration_s"], "exit_code": job["exit_code"],
                              "output": job["output"] or "", "error": job["error"],
                              "artifacts": json.loads(job["artifacts"] or "{}")})


async def delete(request):
    job = row(request.match_info["id"])
    if not authorized(request, job):
        raise web.HTTPNotFound()
    oid = job["id"]
    if job["status"] in ("queued", "running"):
        c = db()
        c.execute("UPDATE orbs SET status='killed', finished=?, gw_token=NULL WHERE id=? AND status IN ('queued','running')",
                  (now(), oid))
        c.commit()
        c.close()
        subprocess.run(["docker", "rm", "-f", oid], capture_output=True, timeout=30)
        # a queued orb never reaches run_one, so nothing else would remove its run dir
        shutil.rmtree(ROOT / "run" / oid, ignore_errors=True)
    return web.json_response({"orb_id": oid, "status": "killed"})


async def queue_list(request):
    if is_public(request):
        raise web.HTTPNotFound()
    c = db()
    rows = c.execute("SELECT id,status,model,created,duration_s,public FROM orbs ORDER BY created DESC LIMIT 50").fetchall()
    c.close()
    return web.json_response({"orbs": [dict(zip(("id", "status", "model", "created", "duration_s", "public"), r)) for r in rows]})


async def limits(request):
    return web.json_response({"models": PUBLIC_MODELS, "default_model": PUBLIC_MODELS[0], "max_seconds": PUBLIC_TTL,
                              "orbs_per_hour": PUBLIC_PER_IP_HOUR, "orbs_per_day": PUBLIC_PER_IP_DAY,
                              "model_calls_per_orb": PUBLIC_CALLS, "network": "none", "files": False})


async def healthz(request):
    if is_public(request):
        return web.json_response({"ok": True})
    c = db()
    counts = dict(c.execute("SELECT status, COUNT(*) FROM orbs GROUP BY status").fetchall())
    c.close()
    return web.json_response({"ok": True, "image": IMAGE, "runtime": RUNTIME, "max_concurrent": MAX_CONCURRENT,
                              "default_model": DEFAULT_MODEL, "key_configured": bool(ROUTER_KEY),
                              "public_models": PUBLIC_MODELS, "counts": counts})


async def index(request):
    return web.FileResponse(HERE / "index.html")


async def llms(request):
    return web.FileResponse(HERE / "llms.txt", headers={"Content-Type": "text/plain; charset=utf-8"})


# --------------------------------------------------------------------- gateway

def gw_job(request):
    tok = request.headers.get("Authorization", "")[7:]
    if not tok:
        raise web.HTTPUnauthorized()
    c = db()
    c.row_factory = sqlite3.Row
    r = c.execute("SELECT * FROM orbs WHERE gw_token=? AND status='running'", (tok,)).fetchone()
    c.close()
    if not r:
        raise web.HTTPUnauthorized()
    return dict(r)


async def gw_chat(request):
    job = gw_job(request)
    if job["calls"] >= job["call_cap"]:
        raise web.HTTPTooManyRequests(text="model call limit for this orb reached")
    try:
        body = await asyncio.wait_for(request.json(), timeout=10)
    except Exception:
        raise web.HTTPBadRequest()
    body["model"] = job["model"]  # the orb can only ever use the model it was dispatched with
    for k in ("max_tokens", "max_completion_tokens"):
        if isinstance(body.get(k), int):
            body[k] = min(body[k], MAX_TOKENS_CAP)
    c = db()
    c.execute("UPDATE orbs SET calls=calls+1 WHERE id=?", (job["id"],))
    c.commit()
    c.close()
    async with ClientSession(timeout=ClientTimeout(total=300)) as s:
        async with s.post(ROUTER_BASE + "/chat/completions", json=body,
                          headers={"Authorization": "Bearer " + ROUTER_KEY}) as up:
            resp = web.StreamResponse(status=up.status,
                                      headers={"Content-Type": up.headers.get("Content-Type", "application/json")})
            await resp.prepare(request)
            async for chunk in up.content.iter_chunked(8192):
                await resp.write(chunk)
            await resp.write_eof()
            return resp


async def gw_models(request):
    gw_job(request)
    async with ClientSession(timeout=ClientTimeout(total=30)) as s:
        async with s.get(ROUTER_BASE + "/models", headers={"Authorization": "Bearer " + ROUTER_KEY}) as up:
            return web.Response(status=up.status, body=await up.read(), content_type="application/json")


# ------------------------------------------------------------------------ main

def main():
    for d in (ROOT, LOG_DIR, ROOT / "run"):
        d.mkdir(parents=True, exist_ok=True)
    if not ROUTER_KEY:
        sys.exit("orbd: ORB_ROUTER_KEY is empty; refusing to start (orbs would exit 0 with no output)")
    c = db()
    c.execute("UPDATE orbs SET status='failed', finished=?, error='orbd restarted while running', gw_token=NULL "
              "WHERE status='running'", (now(),))
    c.commit()
    c.close()

    app = web.Application(client_max_size=1024 * 1024)
    app.router.add_get("/", index)
    app.router.add_get("/llms.txt", llms)
    app.router.add_get("/healthz", healthz)
    app.router.add_get("/v1/orbs/limits", limits)
    app.router.add_post("/v1/orbs", create)
    app.router.add_get("/v1/orbs", queue_list)
    app.router.add_get("/v1/orbs/{id}", status)
    app.router.add_get("/v1/orbs/{id}/result", result)
    app.router.add_delete("/v1/orbs/{id}", delete)

    gw = web.Application(client_max_size=1024 * 1024)
    gw.router.add_post("/v1/chat/completions", gw_chat)
    gw.router.add_get("/v1/models", gw_models)

    async def start(app):
        runner = web.AppRunner(gw, access_log=None)
        await runner.setup()
        await web.TCPSite(runner, GW_BIND, GW_PORT).start()
        app["worker"] = asyncio.create_task(worker(app))
        print(f"orbd gateway on {GW_BIND}:{GW_PORT}", flush=True)

    app.on_startup.append(start)
    host = os.environ.get("ORBD_BIND", "127.0.0.1")
    port = int(os.environ.get("ORBD_PORT", "8765"))
    print(f"orbd api on {host}:{port} image={IMAGE} runtime={RUNTIME} public_models={PUBLIC_MODELS}", flush=True)
    web.run_app(app, host=host, port=port, print=None, access_log=None)


if __name__ == "__main__":
    main()
