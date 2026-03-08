import json
import os
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def env_int(name, default_value):
    raw = os.environ.get(name)
    if raw is None or str(raw).strip() == "":
        return default_value
    try:
        return int(raw)
    except ValueError:
        return default_value


HOST = os.environ.get("AI_SERVICE_HOST", "0.0.0.0").strip() or "0.0.0.0"
PORT = env_int("AI_SERVICE_PORT", 8100)


def legal_moves(board):
    return [i for i, value in enumerate(board) if value not in ("X", "O")]


def choose_move(board):
    # Placeholder policy: pick center > corners > first free.
    candidates = legal_moves(board)
    if not candidates:
        return None
    for p in (4, 0, 2, 6, 8):
        if p in candidates:
            return p
    return candidates[0]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send_json(self, code, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self):
        raw_len = self.headers.get("Content-Length", "0").strip()
        content_len = int(raw_len) if raw_len.isdigit() else 0
        body = self.rfile.read(content_len) if content_len else b""
        if not body:
            return {}
        return json.loads(body.decode("utf-8"))

    def do_OPTIONS(self):
        self.send_response(HTTPStatus.NO_CONTENT)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if self.path == "/health":
            self._send_json(HTTPStatus.OK, {"ok": True, "service": "python-ai"})
            return
        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not Found"})

    def do_POST(self):
        if self.path != "/predict":
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not Found"})
            return
        try:
            body = self._read_json()
        except json.JSONDecodeError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid JSON"})
            return

        board = body.get("board")
        if not isinstance(board, list) or len(board) != 9:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "board must be a list with 9 cells"})
            return

        move = choose_move(board)
        self._send_json(
            HTTPStatus.OK,
            {
                "move": move,
                "engine": "python-placeholder",
                "message": "这里可替换为 PyTorch 模型推理。",
            },
        )


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"AI service running at http://127.0.0.1:{PORT}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down AI service...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
