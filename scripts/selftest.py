import importlib.util
import json
import os
import threading
import time
import urllib.request

os.environ["ALLOW_MOCK_LOGIN"] = "1"

spec = importlib.util.spec_from_file_location("srv", "apps/server/server.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

mod.PORT = 8033
server = mod.ThreadingHTTPServer((mod.HOST, mod.PORT), mod.AppHandler)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
time.sleep(0.2)


def call(method, path, body=None, token=None):
    req = urllib.request.Request(f"http://127.0.0.1:{mod.PORT}{path}", method=method)
    req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    payload = None if body is None else json.dumps(body).encode("utf-8")
    with urllib.request.urlopen(req, data=payload, timeout=2) as resp:
        return json.loads(resp.read().decode("utf-8"))


try:
    user_a = call("POST", "/api/auth/wechat/mock", {"nickname": "A"})
    user_b = call("POST", "/api/auth/wechat/mock", {"nickname": "B"})

    room = call("POST", "/api/rooms", token=user_a["token"])["room"]
    room_id = room["roomId"]
    call("POST", f"/api/rooms/{room_id}/join", token=user_b["token"])
    call("POST", f"/api/rooms/{room_id}/move", {"position": 0}, user_a["token"])
    call("POST", f"/api/rooms/{room_id}/move", {"position": 4}, user_b["token"])
    latest = call("GET", f"/api/rooms/{room_id}", token=user_a["token"])["room"]

    print("PASS")
    print("room:", room_id)
    print("status:", latest["status"])
    print("current:", latest["current"])
    print("board:", latest["board"])
finally:
    server.shutdown()
    server.server_close()
