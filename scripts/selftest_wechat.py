import importlib.util
import json
import threading
import time
import urllib.request

spec = importlib.util.spec_from_file_location("srv", "apps/server/server.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

mod.PORT = 8044
server = mod.ThreadingHTTPServer((mod.HOST, mod.PORT), mod.AppHandler)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
time.sleep(0.2)

try:
    with urllib.request.urlopen(f"http://127.0.0.1:{mod.PORT}/api/auth/wechat/status", timeout=3) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        print("PASS")
        print("configured:", data.get("configured"))
        print("allowMockLogin:", data.get("allowMockLogin"))
        print("redirectUri:", data.get("redirectUri"))
finally:
    server.shutdown()
    server.server_close()
