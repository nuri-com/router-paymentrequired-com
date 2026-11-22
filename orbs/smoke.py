#!/usr/bin/env python3
"""orbs smoke test. Runs ON the agent box against loopback orbd (stdlib only).

Everything is proven through the dispatcher, not by hand-running containers, except
the two infrastructure checks that have no API (orb-to-orb, gateway auth).
  1 health/runtime   2 single orb   3 isolation A->B   4 no network + no real key
  5 concurrency      6 timeout      7 kill
  P public surface: token access, hidden list, model/file limits, rate limit, e2e, gateway auth
  M admin max_calls clamp (router paid tier)
  8 model sweep (every model the router lists)   9 no leftovers
Writes JSON evidence to $EVIDENCE (default /srv/orbd/evidence/smoke-<ts>.json).
"""
import json
import os
import random
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request

ORBD = "http://127.0.0.1:8765"
ROUTER = "https://router.paymentrequired.com/v1/internal"
KEY = open("/root/.router_key").read().strip()
EVID = os.environ.get("EVIDENCE", f"/srv/orbd/evidence/smoke-{int(time.time())}.json")
SWEEP = os.environ.get("SWEEP", "1") == "1"
results = []
PUB = {"X-Orb-Public": "1", "X-Real-IP": f"198.51.100.{random.randint(1, 250)}"}  # what Caddy adds


def call(method, path, body=None, headers=None, timeout=20, base=ORBD):
    headers = dict(headers or {})
    if not {"X-Real-IP", "Authorization", "X-Smoke-Anon"} & set(headers):
        headers["Authorization"] = "Bearer " + KEY  # admin is bearer-only since the hardening
    req = urllib.request.Request(base + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw[:1] in (b"{", b"[") else raw.decode())
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(errors="replace")[:200]


def submit(task, model=None, ttl=None, headers=None):
    b = {"task": task}
    if model:
        b["model"] = model
    if ttl:
        b["ttl_s"] = ttl
    st, d = call("POST", "/v1/orbs", b, headers)
    assert st == 200, (st, d)
    return d["orb_id"], d.get("token")


def wait(oid, limit=240, headers=None, token=None):
    h = dict(headers or {})
    if token:
        h["Authorization"] = "Bearer " + token
    t0 = time.time()
    while time.time() - t0 < limit:
        _, s = call("GET", f"/v1/orbs/{oid}", headers=h)
        if isinstance(s, dict) and s.get("status") in ("done", "failed", "timeout", "killed"):
            if s["status"] == "killed":
                return s, ""
            _, r = call("GET", f"/v1/orbs/{oid}/result", headers=h)
            return s, r.get("output", "")
        time.sleep(2)
    return {"status": "wait_timeout"}, ""


def check(name, ok, detail=""):
    results.append({"test": name, "pass": bool(ok), "detail": str(detail)[:400]})
    print(("PASS " if ok else "FAIL ") + name + (f"  [{str(detail)[:200]}]" if not ok else ""), flush=True)


def containers():
    return subprocess.run(["docker", "ps", "-a", "--filter", "name=^orb-", "--format", "{{.Names}}"],
                          capture_output=True, text=True).stdout.split()


def sh(cmd):
    return subprocess.run(cmd, shell=True, capture_output=True, text=True).stdout.strip()


# 1 health + runtime + network shape
st, h = call("GET", "/healthz")
check("1 healthz key_configured + gVisor runtime", st == 200 and h.get("key_configured") is True
      and h.get("runtime") == "runsc-systrap", h)
check("1 orb-net is internal with icc off",
      sh("docker network inspect -f '{{.Internal}} {{index .Options \"com.docker.network.bridge.enable_icc\"}}' orb-net") == "true false")

# 2 single orb
oid, _ = submit("Reply with exactly: ORB_SMOKE_OK. Nothing else.")
s, out = wait(oid)
check("2 single orb exact reply", s["status"] == "done" and "ORB_SMOKE_OK" in out, (s["status"], out[-120:]))

# 3 isolation A -> B
a, _ = submit("Use the terminal tool to run exactly: echo SECRET_ALPHA7 > /work/marker; echo SECRET_ALPHA7 > /tmp/marker; "
              "echo SECRET_ALPHA7 > ~/marker; cat /work/marker /tmp/marker ~/marker. Then reply with the cat output.")
sa, oa = wait(a)
check("3a orb A wrote its marker (tools work)", sa["status"] == "done" and "SECRET_ALPHA7" in oa, oa[-160:])
b, _ = submit("Use the terminal tool to run exactly: ls -a /work /tmp ~ ; cat /work/marker /tmp/marker ~/marker 2>&1; "
              "ls -d ~/.config/goose/sessions ~/.local/share/goose/sessions 2>&1; env | grep -ci alpha. Reply with the raw command output.")
sb, ob = wait(b)
check("3b orb B sees no marker from A", sb["status"] == "done" and "SECRET_ALPHA7" not in ob, ob[-200:])

# 4 no network at all + the real router key never reaches an orb
e, _ = submit("Use the terminal tool to run exactly: for u in https://example.com https://1.1.1.1 https://router.paymentrequired.com/healthz; "
              "do echo $u $(curl -s -m 6 -o /dev/null -w '%{http_code}' $u); done; echo DNS=$(getent hosts example.com | wc -l); "
              "env | grep ORB_. Reply with the raw output.")
se, oe = wait(e)
codes = {l.split()[0]: l.split()[-1] for l in oe.splitlines() if l.startswith("http")}
check("4 no network: example.com / 1.1.1.1 / router all unreachable",
      codes.get("https://example.com") == "000" and codes.get("https://1.1.1.1") == "000"
      and codes.get("https://router.paymentrequired.com/healthz") == "000", oe[-240:])
check("4 no DNS resolution from inside an orb", "DNS=0" in oe, oe[-160:])
check("4 real router key is NOT inside the orb", se["status"] == "done" and KEY not in oe and "ORB_ROUTER_KEY=" in oe, "key leaked" if KEY in oe else oe[-160:])

# 4c orb-to-orb: two containers on orb-net must not reach each other (icc=false)
sh("docker rm -f orbt-a orbt-b >/dev/null 2>&1")
sh("docker run -d --name orbt-a --runtime runsc-systrap --network orb-net --entrypoint python3 orb:5 -m http.server 8000 >/dev/null")
time.sleep(4)
ip = sh("docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' orbt-a")
r = sh(f"docker run --rm --name orbt-b --runtime runsc-systrap --network orb-net --entrypoint python3 orb:5 -c "
       f"\"import socket;s=socket.socket();s.settimeout(5)\nprint('REACHABLE' if s.connect_ex(('{ip}',8000))==0 else 'blocked')\"")
sh("docker rm -f orbt-a orbt-b >/dev/null 2>&1")
check("4 orb cannot reach another orb", r.strip().endswith("blocked"), (ip, r))

# 5 concurrency
ids = [submit(f"Use the terminal tool to run exactly: sleep 14; echo C{i}. Reply with its output.")[0] for i in range(6)]
peak, t0 = 0, time.time()
while time.time() - t0 < 300:
    states = [call("GET", f"/v1/orbs/{i}")[1].get("status") for i in ids]
    peak = max(peak, states.count("running"))
    if all(x in ("done", "failed", "timeout", "killed") for x in states):
        break
    time.sleep(1)
check("5 concurrency peak == 4", peak == 4, f"peak={peak} final={states}")
check("5 all 6 orbs finished done", all(x == "done" for x in states), states)

# 6 timeout   7 kill
t, _ = submit("Use the terminal tool to run exactly: sleep 300. Then reply DONE.", ttl=30)
s6, _ = wait(t, 150)
check("6 timeout enforced", s6["status"] == "timeout", s6["status"])
time.sleep(3)
check("6 timed-out container removed", t not in containers(), containers())
k, _ = submit("Use the terminal tool to run exactly: sleep 300. Then reply DONE.")
for _ in range(40):
    if call("GET", f"/v1/orbs/{k}")[1].get("status") == "running":
        break
    time.sleep(1)
time.sleep(6)
call("DELETE", f"/v1/orbs/{k}")
time.sleep(8)
check("7 kill sticks", call("GET", f"/v1/orbs/{k}")[1].get("status") == "killed")
check("7 killed container gone", k not in containers(), containers())

# P public surface (what Caddy would send)
st, lim = call("GET", "/v1/orbs/limits", headers=PUB)
pm = lim["models"][0] if isinstance(lim, dict) else None
check("P1 limits endpoint lists public models", st == 200 and pm, lim)
pid, ptok = submit("Reply with exactly: PUBLIC_OK. Nothing else.", headers=PUB)
check("P2 status needs the orb token", call("GET", f"/v1/orbs/{pid}", headers=PUB)[0] == 404
      and call("GET", f"/v1/orbs/{pid}", headers={**PUB, "Authorization": "Bearer wrong"})[0] == 404
      and call("GET", f"/v1/orbs/{pid}", headers={**PUB, "Authorization": "Bearer " + ptok})[0] == 200)
check("P3 job list hidden from public, visible to admin",
      call("GET", "/v1/orbs", headers=PUB)[0] == 404 and call("GET", "/v1/orbs")[0] == 200)
check("P3 public healthz leaks nothing", call("GET", "/healthz", headers=PUB)[1] == {"ok": True})
check("P4 model outside allowlist rejected", call("POST", "/v1/orbs", {"task": "x", "model": "claude-opus-5"}, PUB)[0] == 400)
check("P4 files rejected for public", call("POST", "/v1/orbs", {"task": "x", "files": [{"path": "a", "content": "b"}]}, PUB)[0] == 400)
check("P4 oversize task rejected", call("POST", "/v1/orbs", {"task": "x" * 9000}, PUB)[0] == 400)
st, d = call("POST", "/v1/orbs", {"task": "ttl probe", "ttl_s": 9999}, {**PUB, "X-Real-IP": f"203.0.113.{random.randint(1, 250)}"})
check("P4 ttl clamped to the public maximum", st == 200 and d["ttl_s"] == 300, d)
call("DELETE", f"/v1/orbs/{d['orb_id']}", headers={**PUB, "Authorization": "Bearer " + d["token"]}) if st == 200 else None
check("P4 max_calls rejected for public", call("POST", "/v1/orbs", {"task": "x", "max_calls": 5}, PUB)[0] == 400)
# M: admin max_calls (the router's paid tier asks for 100); clamped to ORB_ADMIN_CALLS, stored as call_cap
caps = {}
for ask in (100, 10**6):
    st, d = call("POST", "/v1/orbs", {"task": "cap probe", "max_calls": ask, "ttl_s": 30})
    if st == 200:
        caps[ask] = (d.get("max_calls"), sqlite3.connect("/srv/orbd/orbd.db").execute(
            "SELECT call_cap FROM orbs WHERE id=?", (d["orb_id"],)).fetchone()[0])
        call("DELETE", f"/v1/orbs/{d['orb_id']}")
admin_cap = int(os.environ.get("ORB_ADMIN_CALLS", "500"))
check("M admin max_calls honoured and clamped to ADMIN_CALLS",
      caps.get(100) == (100, 100) and caps.get(10**6) == (admin_cap, admin_cap)
      and call("POST", "/v1/orbs", {"task": "x", "max_calls": "9"})[0] == 400, caps)
spoof = {"X-Orb-Public": "1", "X-Real-IP": f"192.0.2.{random.randint(1, 250)}"}
codes_rl = []
for _ in range(4):
    st, d = call("POST", "/v1/orbs", {"task": "rate probe"}, spoof)
    codes_rl.append(st)
    if st == 200:
        call("DELETE", f"/v1/orbs/{d['orb_id']}", headers={**spoof, "Authorization": "Bearer " + d["token"]})
check("P5 per-visitor hourly limit (3 ok, 4th 429)", codes_rl == [200, 200, 200, 429], codes_rl)
sp, op_ = wait(pid, 240, PUB, ptok)
check("P6 public orb end-to-end exact reply", sp["status"] == "done" and "PUBLIC_OK" in op_, (sp["status"], op_[-120:]))
dbc = sqlite3.connect("/srv/orbd/orbd.db")
gwtok = dbc.execute("SELECT gw_token, calls FROM orbs WHERE id=?", (pid,)).fetchone()
check("P6 gateway token cleared after the orb finished, calls counted", gwtok and gwtok[0] is None and gwtok[1] >= 1, gwtok)
st401 = sh("curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Authorization: Bearer nope' -d '{}' http://172.28.0.1:8766/v1/chat/completions")
check("P7 gateway rejects unknown token", st401 == "401", st401)


# N hardening from the two security reviews
import concurrent.futures
ANON = {"X-Smoke-Anon": "1"}
check("N1 loopback without a bearer is NOT admin", call("GET", "/v1/orbs", headers=ANON)[0] != 200
      and call("GET", "/healthz", headers=ANON)[1] == {"ok": True}, call("GET", "/healthz", headers=ANON))
check("N2 X-Orb-Public: 0 grants nothing", call("GET", "/v1/orbs", headers={"X-Orb-Public": "0", **ANON})[0] != 200)
check("N3 admin bearer works with edge headers present", call("GET", "/v1/orbs", headers={**PUB, "Authorization": "Bearer " + KEY})[0] == 200)
odd = ["Bearer \u00e9", "Bearer", "bearer " + KEY, "Bearer  " + KEY, "Bearer " + KEY + "x", "Basic " + KEY]
codes_odd = [call("GET", "/v1/orbs", headers={**PUB, "Authorization": b})[0] for b in odd]
check("N4 odd or near-miss bearers are never admin and never 500", all(c in (401, 403, 404) for c in codes_odd), codes_odd)
codes_ttl = [call("POST", "/v1/orbs", {"task": "x", "ttl_s": v})[0] for v in (True, "abc", None, 1.5)]
check("N5 ttl_s must be an integer", codes_ttl == [400, 400, 400, 400], codes_ttl)
st, d = call("POST", "/v1/orbs", {"task": "ttl floor", "ttl_s": -5})
check("N5 negative ttl_s is clamped to 30, not accepted as-is", st == 200 and d.get("ttl_s") == 30, (st, d))
if st == 200:
    call("DELETE", f"/v1/orbs/{d['orb_id']}")
dbn = sqlite3.connect("/srv/orbd/orbd.db")
seg, last = random.randint(1, 9999), random.randint(1, 250)
for ip, want in ((f"2001:db8:{seg:x}:2::abcd", f"2001:db8:{seg:x}:2::/64"), (f"::ffff:203.0.113.{last}", f"203.0.113.{last}")):
    st, d = call("POST", "/v1/orbs", {"task": "ip probe"}, {**PUB, "X-Real-IP": ip})
    got = dbn.execute("SELECT ip FROM orbs WHERE id=?", (d["orb_id"],)).fetchone() if st == 200 else None
    check(f"N6 client ip {ip} is stored as {want}", st == 200 and got and got[0] == want, (st, got))
    if st == 200:
        call("DELETE", f"/v1/orbs/{d['orb_id']}", headers={**PUB, "X-Real-IP": ip, "Authorization": "Bearer " + d["token"]})

# N7 gateway: call-cap race, odd limits, pinned model list (needs an orb that stays running)
rid, _ = submit("Use the terminal tool to run `sleep 150`, then reply DONE.", model=pm, ttl=200)
gw, t0 = None, time.time()
while time.time() - t0 < 120 and not gw:
    row = dbn.execute("SELECT gw_token, calls FROM orbs WHERE id=? AND status='running'", (rid,)).fetchone()
    gw = row[0] if row and row[0] else None
    time.sleep(0.5)
if not gw:
    check("N7 orb reached running with a gateway token", False, "never running")
else:
    G = "http://172.28.0.1:8766"
    H = {"Authorization": "Bearer " + gw}
    msg = [{"role": "user", "content": "Say OK"}]
    check("N7 non-positive or non-integer max_tokens rejected",
          [call("POST", "/v1/chat/completions", {"messages": msg, "max_tokens": v}, H, 30, G)[0] for v in (-1, "5", 0)] == [400, 400, 400])
    st, ml = call("GET", "/v1/models", headers=H, base=G)
    check("N7 gateway lists only the pinned model", st == 200 and [m["id"] for m in ml["data"]] == [pm], (st, ml))
    before = dbn.execute("SELECT calls FROM orbs WHERE id=?", (rid,)).fetchone()[0]
    cap = before + 3
    dbn.execute("UPDATE orbs SET call_cap=? WHERE id=?", (cap, rid)); dbn.commit()
    def one(_):
        return call("POST", "/v1/chat/completions", {"messages": msg, "max_tokens": 5, "n": 3, "models": ["x"]}, H, 90, G)
    with concurrent.futures.ThreadPoolExecutor(12) as ex:
        res = list(ex.map(one, range(12)))
    n200 = sum(1 for st_, _b in res if st_ == 200)
    n429 = sum(1 for st_, _b in res if st_ == 429)
    after = dbn.execute("SELECT calls FROM orbs WHERE id=?", (rid,)).fetchone()[0]
    check("N7 call cap holds under 12 parallel calls", after <= cap and n200 <= 3 and n200 + n429 >= 10,
          f"before={before} cap={cap} after={after} 200={n200} 429={n429} codes={[r[0] for r in res]}")
    ok_body = next((b for st_, b in res if st_ == 200 and isinstance(b, dict)), None)
    check("N7 n is forced to 1", ok_body is None or len(ok_body.get("choices", [])) == 1, ok_body and len(ok_body.get("choices", [])))
call("DELETE", f"/v1/orbs/{rid}")

# N8 symlinks planted by an admin orb must not leak host files through artifacts
sid, _ = submit("Use the terminal tool to run exactly: ln -s /etc/hostname /work/leak.txt; ln -s /etc /work/etcdir; echo ok > /work/ok.txt   Then reply DONE.", model="step-5-preview", ttl=240)
ss, _o = wait(sid, 300)
arts = call("GET", f"/v1/orbs/{sid}/result")[1].get("artifacts", {})
hostname = open("/etc/hostname").read().strip()
check("N8 symlinks are not followed, regular files still returned",
      "ok.txt" in arts and not any(k.startswith(("leak", "etcdir")) for k in arts) and not any(hostname in v for v in arts.values()),
      (ss.get("status"), list(arts)))

# 8 model sweep (admin path, every router model)
if SWEEP:
    req = urllib.request.Request(ROUTER + "/models", headers={"Authorization": "Bearer " + KEY})
    models = [m["id"] for m in json.load(urllib.request.urlopen(req, timeout=20))["data"]]
    jobs = {m: submit("Reply with exactly: MODEL_OK. Nothing else.", model=m, ttl=240)[0] for m in models}
    sweep = {}
    for m, oid in jobs.items():
        s, out = wait(oid, 600)
        ok = s["status"] == "done" and "MODEL_OK" in out
        sweep[m] = {"ok": ok, "status": s["status"], "dur_s": s.get("duration_s"), "tail": out[-160:]}
        print(("PASS " if ok else "FAIL ") + f"8 model {m} {s['status']} {s.get('duration_s')}s", flush=True)
    results.append({"test": "8 model sweep", "pass": all(v["ok"] for v in sweep.values()),
                    "detail": f"{sum(v['ok'] for v in sweep.values())}/{len(sweep)}", "models": sweep})

# 9 leftovers
time.sleep(5)
check("9 no leftover orb containers", containers() == [], containers())
check("9 no leftover run dirs", os.listdir("/srv/orbd/run") == [], os.listdir("/srv/orbd/run"))

os.makedirs(os.path.dirname(EVID), exist_ok=True)
json.dump({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "results": results}, open(EVID, "w"), indent=1)
failed = [r["test"] for r in results if not r["pass"]]
print(f"\nSUMMARY {len(results) - len(failed)}/{len(results)} pass; failed={failed}; evidence {EVID}")
sys.exit(1 if failed else 0)
