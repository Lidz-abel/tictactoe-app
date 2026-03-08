import json
import os
import time
import uuid
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, urlencode, urlparse
from urllib.request import urlopen

DEFAULT_HOST = "0.0.0.0"
DEFAULT_PORT = 8000

APPS_DIR = Path(__file__).resolve().parents[1]
PROJECT_DIR = APPS_DIR.parent
CLIENT_DIR = APPS_DIR / "client"

WECHAT_AUTHORIZE_URL = "https://open.weixin.qq.com/connect/qrconnect"
WECHAT_ACCESS_TOKEN_URL = "https://api.weixin.qq.com/sns/oauth2/access_token"
WECHAT_USERINFO_URL = "https://api.weixin.qq.com/sns/userinfo"
WECHAT_SCOPE = "snsapi_login"
LOGIN_STATE_TTL_MS = 10 * 60 * 1000

SESSIONS = {}
ROOMS = {}
LOGIN_STATES = {}

WIN_LINES = (
    (0, 1, 2),
    (3, 4, 5),
    (6, 7, 8),
    (0, 3, 6),
    (1, 4, 7),
    (2, 5, 8),
    (0, 4, 8),
    (2, 4, 6),
)


def parse_env_assignment(line):
    text = line.strip()
    if not text or text.startswith("#"):
        return None
    if text.startswith("export "):
        text = text[7:].strip()
    if "=" not in text:
        return None
    key, value = text.split("=", 1)
    key = key.strip()
    value = value.strip()
    if not key:
        return None

    if value and value[0] in ("'", '"') and value[-1:] == value[0]:
        quote_char = value[0]
        value = value[1:-1]
        if quote_char == '"':
            value = bytes(value, "utf-8").decode("unicode_escape")
        return key, value

    if " #" in value:
        value = value.split(" #", 1)[0].rstrip()
    return key, value


def load_env_files():
    env_paths = (PROJECT_DIR / ".env", PROJECT_DIR / ".env.local")
    shell_defined_keys = set(os.environ.keys())
    for env_path in env_paths:
        if not env_path.exists() or not env_path.is_file():
            continue
        try:
            lines = env_path.read_text(encoding="utf-8").splitlines()
        except OSError as err:
            print(f"Warning: unable to read {env_path}: {err}")
            continue
        for line in lines:
            parsed = parse_env_assignment(line)
            if not parsed:
                continue
            key, value = parsed
            if key in shell_defined_keys:
                continue
            os.environ[key] = value


def env_int(name, default_value):
    raw = os.environ.get(name)
    if raw is None:
        return default_value
    text = str(raw).strip()
    if not text:
        return default_value
    try:
        return int(text)
    except ValueError:
        print(f"Warning: invalid integer for {name}={text!r}, fallback to {default_value}")
        return default_value


load_env_files()
HOST = os.environ.get("SERVER_HOST", DEFAULT_HOST).strip() or DEFAULT_HOST
PORT = env_int("SERVER_PORT", DEFAULT_PORT)


def now_ms():
    return int(time.time() * 1000)


def wechat_app_id():
    return os.environ.get("WECHAT_APP_ID", "").strip()


def wechat_app_secret():
    return os.environ.get("WECHAT_APP_SECRET", "").strip()


def wechat_redirect_uri():
    configured = os.environ.get("WECHAT_REDIRECT_URI", "").strip()
    if configured:
        return configured
    return f"http://127.0.0.1:{PORT}/api/auth/wechat/callback"


def login_success_url():
    return os.environ.get("APP_LOGIN_SUCCESS_URL", "/index.html").strip() or "/index.html"


def allow_mock_login():
    value = os.environ.get("ALLOW_MOCK_LOGIN", "1").strip().lower()
    return value in ("1", "true", "yes", "on")


def is_wechat_configured():
    return bool(wechat_app_id() and wechat_app_secret())


def prune_login_states():
    expired_before = now_ms() - LOGIN_STATE_TTL_MS
    expired_keys = [k for k, t in LOGIN_STATES.items() if t < expired_before]
    for key in expired_keys:
        LOGIN_STATES.pop(key, None)


def create_login_state():
    prune_login_states()
    state = uuid.uuid4().hex
    LOGIN_STATES[state] = now_ms()
    return state


def consume_login_state(state):
    prune_login_states()
    created_at = LOGIN_STATES.pop(state, None)
    if created_at is None:
        return False
    return (now_ms() - created_at) <= LOGIN_STATE_TTL_MS


def build_wechat_login_url(state):
    params = {
        "appid": wechat_app_id(),
        "redirect_uri": wechat_redirect_uri(),
        "response_type": "code",
        "scope": WECHAT_SCOPE,
        "state": state,
    }
    return f"{WECHAT_AUTHORIZE_URL}?{urlencode(params)}#wechat_redirect"


def fetch_json(url):
    try:
        with urlopen(url, timeout=8) as resp:
            payload = resp.read().decode("utf-8")
            return json.loads(payload)
    except HTTPError as err:
        message = err.read().decode("utf-8", errors="ignore")
        raise RuntimeError(f"WeChat HTTP error {err.code}: {message}") from err
    except URLError as err:
        raise RuntimeError(f"Unable to reach WeChat API: {err.reason}") from err
    except json.JSONDecodeError as err:
        raise RuntimeError(f"Invalid JSON from WeChat API: {err}") from err


def exchange_wechat_user(code):
    token_params = {
        "appid": wechat_app_id(),
        "secret": wechat_app_secret(),
        "code": code,
        "grant_type": "authorization_code",
    }
    token_url = f"{WECHAT_ACCESS_TOKEN_URL}?{urlencode(token_params)}"
    token_data = fetch_json(token_url)

    if token_data.get("errcode"):
        raise RuntimeError(f"WeChat token exchange failed: {token_data}")

    access_token = token_data.get("access_token")
    openid = token_data.get("openid")
    if not access_token or not openid:
        raise RuntimeError(f"Missing access_token/openid in response: {token_data}")

    info_params = {"access_token": access_token, "openid": openid, "lang": "zh_CN"}
    info_url = f"{WECHAT_USERINFO_URL}?{urlencode(info_params)}"

    user_data = {}
    try:
        user_data = fetch_json(info_url)
        if user_data.get("errcode"):
            user_data = {}
    except RuntimeError:
        user_data = {}

    unionid = user_data.get("unionid") or token_data.get("unionid")
    uid = unionid or openid
    nickname = user_data.get("nickname") or f"微信用户-{openid[-6:]}"
    avatar = user_data.get("headimgurl") or ""
    return {
        "id": f"wx_{uid}",
        "nickname": nickname,
        "provider": "wechat",
        "avatar": avatar,
        "openid": openid,
        "unionid": unionid,
    }


def callback_redirect(token=None, error=None):
    base = login_success_url()
    separator = "&" if "?" in base else "?"
    if token:
        return f"{base}{separator}auth_token={quote(token, safe='')}"
    safe_error = quote(error or "wechat_auth_failed", safe="")
    return f"{base}{separator}auth_error={safe_error}"


def check_winner(board):
    for a, b, c in WIN_LINES:
        if board[a] and board[a] == board[b] == board[c]:
            return board[a]
    return None


def board_full(board):
    return all(cell in ("X", "O") for cell in board)


def room_snapshot(room):
    return {
        "roomId": room["id"],
        "players": room["players"],
        "board": room["board"],
        "current": room["current"],
        "status": room["status"],
        "winner": room["winner"],
        "version": room["version"],
        "updatedAt": room["updatedAt"],
    }


def new_room_id():
    while True:
        room_id = uuid.uuid4().hex[:6].upper()
        if room_id not in ROOMS:
            return room_id


def touch_room(room):
    room["version"] += 1
    room["updatedAt"] = now_ms()


class AppHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        print("[%s] %s" % (self.log_date_time_string(), fmt % args))

    def _set_common_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def _send_json(self, code, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self._set_common_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send_text(self, code, text):
        data = text.encode("utf-8")
        self.send_response(code)
        self._set_common_headers()
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _send_redirect(self, location):
        self.send_response(HTTPStatus.FOUND)
        self._set_common_headers()
        self.send_header("Location", location)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _send_file(self, file_path):
        suffix_map = {
            ".html": "text/html; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".js": "application/javascript; charset=utf-8",
            ".json": "application/json; charset=utf-8",
        }
        content_type = suffix_map.get(file_path.suffix.lower(), "application/octet-stream")
        data = file_path.read_bytes()
        self.send_response(HTTPStatus.OK)
        self._set_common_headers()
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self):
        raw_len = self.headers.get("Content-Length", "0").strip()
        content_len = int(raw_len) if raw_len.isdigit() else 0
        body = self.rfile.read(content_len) if content_len else b""
        if not body:
            return {}
        try:
            return json.loads(body.decode("utf-8"))
        except json.JSONDecodeError:
            raise ValueError("Invalid JSON")

    def _get_user_from_auth(self):
        auth = (self.headers.get("Authorization") or "").strip()
        if not auth.startswith("Bearer "):
            return None
        token = auth[7:].strip()
        user = SESSIONS.get(token)
        return user

    def _match_room_path(self, path, action=None):
        # path examples:
        # /api/rooms/{room_id}
        # /api/rooms/{room_id}/join
        # /api/rooms/{room_id}/move
        parts = path.strip("/").split("/")
        if len(parts) < 3:
            return None
        if parts[0] != "api" or parts[1] != "rooms":
            return None
        room_id = parts[2]
        if action is None and len(parts) == 3:
            return room_id
        if action and len(parts) == 4 and parts[3] == action:
            return room_id
        return None

    def _serve_static(self, path):
        if path in ("/", "/index.html"):
            file_path = CLIENT_DIR / "index.html"
        else:
            rel = path.lstrip("/")
            file_path = (CLIENT_DIR / rel).resolve()
            try:
                file_path.relative_to(CLIENT_DIR.resolve())
            except ValueError:
                self._send_text(HTTPStatus.FORBIDDEN, "Forbidden")
                return
        if not file_path.exists() or not file_path.is_file():
            self._send_text(HTTPStatus.NOT_FOUND, "Not Found")
            return
        self._send_file(file_path)

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self._set_common_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)

        if path == "/api/health":
            self._send_json(HTTPStatus.OK, {"ok": True, "ts": now_ms()})
            return

        if path == "/api/auth/wechat/status":
            app_id = wechat_app_id()
            app_tail = app_id[-4:] if len(app_id) > 4 else app_id
            self._send_json(
                HTTPStatus.OK,
                {
                    "configured": is_wechat_configured(),
                    "allowMockLogin": allow_mock_login(),
                    "appIdTail": app_tail,
                    "redirectUri": wechat_redirect_uri(),
                },
            )
            return

        if path == "/api/auth/wechat/start":
            if not is_wechat_configured():
                self._send_json(
                    HTTPStatus.INTERNAL_SERVER_ERROR,
                    {"error": "Missing WECHAT_APP_ID or WECHAT_APP_SECRET"},
                )
                return
            state = create_login_state()
            self._send_redirect(build_wechat_login_url(state))
            return

        if path == "/api/auth/wechat/callback":
            if not is_wechat_configured():
                self._send_redirect(callback_redirect(error="server_wechat_not_configured"))
                return

            state = (query.get("state") or [""])[0].strip()
            code = (query.get("code") or [""])[0].strip()
            if not state or not consume_login_state(state):
                self._send_redirect(callback_redirect(error="invalid_or_expired_state"))
                return
            if not code or code == "authdeny":
                self._send_redirect(callback_redirect(error="user_denied_or_missing_code"))
                return

            try:
                user = exchange_wechat_user(code)
            except RuntimeError as err:
                print(f"WeChat auth error: {err}")
                self._send_redirect(callback_redirect(error="wechat_exchange_failed"))
                return

            token = uuid.uuid4().hex
            SESSIONS[token] = user
            self._send_redirect(callback_redirect(token=token))
            return

        if path == "/api/auth/me":
            user = self._get_user_from_auth()
            if not user:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Missing or invalid token"})
                return
            self._send_json(HTTPStatus.OK, {"user": user})
            return

        room_id = self._match_room_path(path)
        if room_id:
            user = self._get_user_from_auth()
            if not user:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Missing or invalid token"})
                return
            room = ROOMS.get(room_id)
            if not room:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Room not found"})
                return
            self._send_json(HTTPStatus.OK, {"room": room_snapshot(room)})
            return

        self._serve_static(path)

    def do_POST(self):
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/auth/wechat/mock":
            if not allow_mock_login():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not Found"})
                return
            try:
                body = self._read_json()
            except ValueError as err:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
                return
            nickname = (body.get("nickname") or "").strip()
            if not nickname:
                nickname = f"玩家-{uuid.uuid4().hex[:4]}"
            user = {"id": uuid.uuid4().hex[:8], "nickname": nickname}
            token = uuid.uuid4().hex
            SESSIONS[token] = user
            self._send_json(
                HTTPStatus.OK,
                {
                    "token": token,
                    "user": user,
                    "provider": "wechat-mock",
                    "message": "开发调试使用 mock 登录。",
                },
            )
            return

        if path == "/api/rooms":
            user = self._get_user_from_auth()
            if not user:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Missing or invalid token"})
                return

            room_id = new_room_id()
            room = {
                "id": room_id,
                "players": {"X": user, "O": None},
                "board": [""] * 9,
                "current": "X",
                "status": "waiting",
                "winner": None,
                "version": 1,
                "updatedAt": now_ms(),
            }
            ROOMS[room_id] = room
            self._send_json(HTTPStatus.CREATED, {"room": room_snapshot(room)})
            return

        room_id = self._match_room_path(path, action="join")
        if room_id:
            user = self._get_user_from_auth()
            if not user:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Missing or invalid token"})
                return
            room = ROOMS.get(room_id)
            if not room:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Room not found"})
                return

            if room["players"]["X"]["id"] == user["id"]:
                self._send_json(HTTPStatus.OK, {"room": room_snapshot(room)})
                return

            if room["players"]["O"] is None:
                room["players"]["O"] = user
                room["status"] = "playing"
                touch_room(room)
                self._send_json(HTTPStatus.OK, {"room": room_snapshot(room)})
                return

            if room["players"]["O"]["id"] == user["id"]:
                self._send_json(HTTPStatus.OK, {"room": room_snapshot(room)})
                return

            self._send_json(HTTPStatus.CONFLICT, {"error": "Room is full"})
            return

        room_id = self._match_room_path(path, action="move")
        if room_id:
            user = self._get_user_from_auth()
            if not user:
                self._send_json(HTTPStatus.UNAUTHORIZED, {"error": "Missing or invalid token"})
                return

            room = ROOMS.get(room_id)
            if not room:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": "Room not found"})
                return

            if room["status"] not in ("playing",):
                self._send_json(HTTPStatus.CONFLICT, {"error": "Game is not in playing state"})
                return

            x_user = room["players"]["X"]
            o_user = room["players"]["O"]
            if not o_user:
                self._send_json(HTTPStatus.CONFLICT, {"error": "Need 2 players before move"})
                return

            me_symbol = None
            if x_user["id"] == user["id"]:
                me_symbol = "X"
            elif o_user["id"] == user["id"]:
                me_symbol = "O"

            if not me_symbol:
                self._send_json(HTTPStatus.FORBIDDEN, {"error": "You are not in this room"})
                return

            if room["current"] != me_symbol:
                self._send_json(HTTPStatus.CONFLICT, {"error": "Not your turn"})
                return

            try:
                body = self._read_json()
            except ValueError as err:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
                return

            position = body.get("position")
            if not isinstance(position, int):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "position must be an integer"})
                return
            if position < 0 or position > 8:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "position out of range"})
                return
            if room["board"][position]:
                self._send_json(HTTPStatus.CONFLICT, {"error": "Cell already occupied"})
                return

            room["board"][position] = me_symbol
            winner_symbol = check_winner(room["board"])
            if winner_symbol:
                room["status"] = "won"
                room["winner"] = winner_symbol
            elif board_full(room["board"]):
                room["status"] = "draw"
                room["winner"] = None
            else:
                room["current"] = "O" if room["current"] == "X" else "X"
            touch_room(room)
            self._send_json(HTTPStatus.OK, {"room": room_snapshot(room)})
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Unknown endpoint"})


def main():
    if not CLIENT_DIR.exists():
        raise RuntimeError(f"Client directory not found: {CLIENT_DIR}")
    server = ThreadingHTTPServer((HOST, PORT), AppHandler)
    print(f"Server running at http://127.0.0.1:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
