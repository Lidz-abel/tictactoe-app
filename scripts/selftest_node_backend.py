import json
import os
import socket
import subprocess
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NODE_EXE_LOCAL = os.path.join(ROOT, "tools", "node", "current", "node.exe")
NODE_EXE = NODE_EXE_LOCAL if os.path.exists(NODE_EXE_LOCAL) else "node"
SERVER_JS = os.path.join(ROOT, "apps", "server-node", "server.js")
PORT = 8055


def db_target():
    host = os.environ.get("PGHOST", "127.0.0.1")
    try:
        port = int(os.environ.get("PGPORT", "5432"))
    except ValueError:
        port = 5432
    return host, port


def can_connect_db(host, port):
    try:
        with socket.create_connection((host, port), timeout=1.5):
            return True
    except OSError:
        return False


def call(method, path, body=None, token=None):
    req = urllib.request.Request(f"http://127.0.0.1:{PORT}{path}", method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    payload = None if body is None else json.dumps(body).encode("utf-8")
    with urllib.request.urlopen(req, data=payload, timeout=3) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    host, port = db_target()
    if not can_connect_db(host, port):
        print(f"SKIP: PostgreSQL not reachable at {host}:{port}")
        return

    env = os.environ.copy()
    env["SERVER_PORT"] = str(PORT)
    env["ALLOW_MOCK_LOGIN"] = "1"
    proc = subprocess.Popen([NODE_EXE, SERVER_JS], cwd=ROOT, env=env)
    try:
        time.sleep(0.8)
        a = call("POST", "/api/auth/wechat/mock", {"nickname": "A"})
        b = call("POST", "/api/auth/wechat/mock", {"nickname": "B"})
        room = call("POST", "/api/rooms", token=a["token"])["room"]
        room_id = room["roomId"]
        call("POST", f"/api/rooms/{room_id}/join", token=b["token"])
        call("POST", f"/api/rooms/{room_id}/move", {"position": 0}, a["token"])
        call("POST", f"/api/rooms/{room_id}/move", {"position": 4}, b["token"])
        latest = call("GET", f"/api/rooms/{room_id}", token=a["token"])["room"]
        print("PASS")
        print("room:", room_id)
        print("status:", latest["status"])
        print("current:", latest["current"])
        print("board:", latest["board"])
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    main()
