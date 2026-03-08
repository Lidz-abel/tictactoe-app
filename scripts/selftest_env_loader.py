import importlib.util
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
env_path = ROOT / ".env"
env_local_path = ROOT / ".env.local"

if env_path.exists() or env_local_path.exists():
    print("SKIP: .env or .env.local already exists, env loader test not executed.")
    raise SystemExit(0)

os.environ["WECHAT_APP_ID"] = "shell-app-id"
os.environ.pop("SERVER_PORT", None)
os.environ.pop("ALLOW_MOCK_LOGIN", None)
os.environ.pop("APP_LOGIN_SUCCESS_URL", None)

env_path.write_text(
    "SERVER_PORT=9100\n"
    "ALLOW_MOCK_LOGIN=0\n"
    "WECHAT_APP_ID=file-app-id\n"
    "APP_LOGIN_SUCCESS_URL=https://file.example.com/index.html\n",
    encoding="utf-8",
)
env_local_path.write_text(
    "SERVER_PORT=9200\n"
    "ALLOW_MOCK_LOGIN=1\n"
    "APP_LOGIN_SUCCESS_URL=https://local.example.com/index.html\n",
    encoding="utf-8",
)

try:
    spec = importlib.util.spec_from_file_location("srv", str(ROOT / "apps" / "server" / "server.py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    assert module.PORT == 9200, f"expected PORT=9200, got {module.PORT}"
    assert module.allow_mock_login() is True, "ALLOW_MOCK_LOGIN should be True from .env.local"
    assert module.wechat_app_id() == "shell-app-id", "shell env should override file values"
    assert (
        module.login_success_url() == "https://local.example.com/index.html"
    ), "APP_LOGIN_SUCCESS_URL should come from .env.local"
    print("PASS")
finally:
    try:
        env_path.unlink(missing_ok=True)
    except PermissionError:
        env_path.write_text("", encoding="utf-8")
    try:
        env_local_path.unlink(missing_ok=True)
    except PermissionError:
        env_local_path.write_text("", encoding="utf-8")
