import json
import subprocess
import time
import urllib.request


def main():
    proc = subprocess.Popen(["python", "apps/ai-service/server.py"])
    try:
        time.sleep(0.6)
        with urllib.request.urlopen("http://127.0.0.1:8100/health", timeout=3) as resp:
            health = json.loads(resp.read().decode("utf-8"))
        assert health.get("ok") is True

        body = json.dumps({"board": ["", "", "", "", "", "", "", "", ""]}).encode("utf-8")
        req = urllib.request.Request(
            "http://127.0.0.1:8100/predict",
            method="POST",
            data=body,
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            pred = json.loads(resp.read().decode("utf-8"))
        assert isinstance(pred.get("move"), (int, type(None)))
        print("PASS")
        print("health:", health)
        print("predict:", pred)
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    main()
