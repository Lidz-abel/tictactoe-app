import pathlib
import sys


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: print_lines.py <file> [start] [end]")
        return 1
    file_path = pathlib.Path(sys.argv[1])
    lines = file_path.read_text(encoding="utf-8").splitlines()
    start = int(sys.argv[2]) if len(sys.argv) >= 3 else 1
    end = int(sys.argv[3]) if len(sys.argv) >= 4 else len(lines)
    start = max(1, start)
    end = min(len(lines), end)
    for i in range(start - 1, end):
        print(f"{i + 1}:{lines[i]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
