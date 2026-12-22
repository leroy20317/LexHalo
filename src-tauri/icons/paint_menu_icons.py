#!/usr/bin/env python3
"""调用统一入口生成桌面图标资源。"""

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def main() -> int:
    cmd = ["node", str(ROOT / "scripts" / "generate-icons.mjs")]
    return subprocess.run(cmd, cwd=str(ROOT)).returncode


if __name__ == "__main__":
    sys.exit(main())
