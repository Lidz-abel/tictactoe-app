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
PORT = 8077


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
    with urllib.request.urlopen(req, data=payload, timeout=4) as resp:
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
        ua = call("POST", "/api/auth/wechat/mock", {"nickname": "A"})
        ub = call("POST", "/api/auth/wechat/mock", {"nickname": "B"})
        room = call("POST", "/api/rooms", token=ua["token"])["room"]
        room_id = room["roomId"]
        call("POST", f"/api/rooms/{room_id}/join", token=ub["token"])

        room_list = call("GET", "/api/rooms")["rooms"]
        assert any(r["roomId"] == room_id for r in room_list), "room list missing created room"

        # A wins: 0,1,2
        call("POST", f"/api/rooms/{room_id}/move", {"position": 0}, ua["token"])
        call("POST", f"/api/rooms/{room_id}/move", {"position": 3}, ub["token"])
        call("POST", f"/api/rooms/{room_id}/move", {"position": 1}, ua["token"])
        call("POST", f"/api/rooms/{room_id}/move", {"position": 4}, ub["token"])
        end_room = call("POST", f"/api/rooms/{room_id}/move", {"position": 2}, ua["token"])["room"]
        assert end_room["status"] == "won", "game should end with winner"

        rec_a = call("GET", "/api/records/me", token=ua["token"])["records"]
        assert rec_a, "records for player A should not be empty"

        profile_a = call("GET", "/api/profile/me", token=ua["token"])
        assert "rating" in profile_a, "profile endpoint should return rating field"

        leaderboard = call("GET", "/api/leaderboard")["leaderboard"]
        assert leaderboard, "leaderboard should not be empty after finished game"

        rematch = call("POST", f"/api/rooms/{room_id}/rematch", token=ub["token"])["room"]
        assert rematch["status"] == "playing", "rematch should enter playing state"
        assert rematch["round"] == 2, "round should increase after rematch"

        leave = call("POST", f"/api/rooms/{room_id}/leave", token=ua["token"])
        assert leave["removed"] is False, "room should remain when one player leaves"
        assert leave["room"]["status"] == "waiting", "room should become waiting after leave"

        uc = call("POST", "/api/auth/wechat/mock", {"nickname": "C"})
        quick = call("POST", "/api/matchmaking/quick", token=uc["token"])
        assert quick["room"]["roomId"], "quick matchmaking should return a room"

        print("PASS")
        print("room:", room_id)
        print("round_after_rematch:", rematch["round"])
        print("records_player_a:", len(rec_a))
        print("leaderboard_size:", len(leaderboard))
        print("quick_room:", quick["room"]["roomId"])
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    main()
