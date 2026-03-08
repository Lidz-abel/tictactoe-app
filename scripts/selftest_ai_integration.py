import json
import os
import subprocess
import time
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NODE_EXE_LOCAL = os.path.join(ROOT, "tools", "node", "current", "node.exe")
NODE_EXE = NODE_EXE_LOCAL if os.path.exists(NODE_EXE_LOCAL) else "node"
NODE_SERVER = os.path.join(ROOT, "apps", "server-node", "server.js")
NODE_PORT = 8066
AI_PORT = 8166


def post_json(url, body):
    req = urllib.request.Request(
        url,
        method="POST",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=4) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main():
    ai_env = os.environ.copy()
    ai_env["AI_SERVICE_PORT"] = str(AI_PORT)
    ai_proc = subprocess.Popen(["python", "apps/ai-service/server.py"], cwd=ROOT, env=ai_env)

    node_env = os.environ.copy()
    node_env["SERVER_PORT"] = str(NODE_PORT)
    node_env["AI_SERVICE_PORT"] = str(AI_PORT)
    node_env["ALLOW_MOCK_LOGIN"] = "1"
    node_proc = subprocess.Popen([NODE_EXE, NODE_SERVER], cwd=ROOT, env=node_env)

    try:
        time.sleep(0.9)
        result = post_json(
            f"http://127.0.0.1:{NODE_PORT}/api/ai/move",
            {"board": ["", "", "", "", "", "", "", "", ""]},
        )
        assert isinstance(result.get("move"), (int, type(None)))
        print("PASS")
        print("result:", result)
    finally:
        node_proc.terminate()
        ai_proc.terminate()
        for proc in (node_proc, ai_proc):
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()


if __name__ == "__main__":
    main()
