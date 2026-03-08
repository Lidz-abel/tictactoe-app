import json
import os
import shutil
import zipfile
from pathlib import Path
from urllib.request import urlopen


ROOT_DIR = Path(__file__).resolve().parents[1]
TOOLS_DIR = ROOT_DIR / "tools" / "node"
CACHE_DIR = TOOLS_DIR / "cache"
CURRENT_DIR = TOOLS_DIR / "current"
INDEX_URL = "https://nodejs.org/dist/index.json"


def fetch_json(url):
    with urlopen(url, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def choose_version(index_data):
    forced = os.environ.get("NODE_VERSION", "").strip()
    if forced:
        for item in index_data:
            if item.get("version") == forced:
                return item
        raise RuntimeError(f"NODE_VERSION {forced} not found in Node index")

    for item in index_data:
        if item.get("lts") and "win-x64-zip" in (item.get("files") or []):
            return item
    raise RuntimeError("No suitable LTS win-x64 zip version found")


def download_file(url, out_path):
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with urlopen(url, timeout=60) as resp, out_path.open("wb") as fw:
        while True:
            chunk = resp.read(1024 * 128)
            if not chunk:
                break
            fw.write(chunk)


def clean_dir(path):
    if not path.exists():
        return
    shutil.rmtree(path)


def main():
    TOOLS_DIR.mkdir(parents=True, exist_ok=True)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)

    index_data = fetch_json(INDEX_URL)
    release = choose_version(index_data)
    version = release["version"]
    zip_name = f"node-{version}-win-x64.zip"
    download_url = f"https://nodejs.org/dist/{version}/{zip_name}"
    zip_path = CACHE_DIR / zip_name

    if not zip_path.exists():
        print(f"Downloading {download_url}")
        download_file(download_url, zip_path)
    else:
        print(f"Using cached {zip_name}")

    extract_temp = TOOLS_DIR / f"_extract_{version}"
    clean_dir(extract_temp)
    extract_temp.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "r") as zf:
        zf.extractall(extract_temp)

    extracted_roots = [p for p in extract_temp.iterdir() if p.is_dir()]
    if len(extracted_roots) != 1:
        raise RuntimeError(f"Unexpected zip layout for {zip_name}")
    extracted_root = extracted_roots[0]

    clean_dir(CURRENT_DIR)
    extracted_root.replace(CURRENT_DIR)
    clean_dir(extract_temp)

    (TOOLS_DIR / "VERSION.txt").write_text(version + "\n", encoding="utf-8")
    print(f"Installed Node {version} to {CURRENT_DIR}")
    print(f"node executable: {CURRENT_DIR / 'node.exe'}")
    print(f"npm executable: {CURRENT_DIR / 'npm.cmd'}")


if __name__ == "__main__":
    main()
