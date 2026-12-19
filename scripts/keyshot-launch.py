"""Run the packaged server with the application's isolated Python."""
from pathlib import Path
import sys

root = Path(__file__).resolve().parent
sys.path[:0] = [str(root), str(root / "win32"), str(root / "win32/lib"), str(root / "Pythonwin")]
import pywin32_bootstrap
from keyshotmcp.cli import main

if __name__ == "__main__":
    raise SystemExit(main())
