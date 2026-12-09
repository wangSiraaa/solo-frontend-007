#!/usr/bin/env python3
"""无 root 环境下为 Playwright Chromium 抓取运行库：
解析 Debian 仓库 Packages 索引 -> 递归解析依赖 -> 下载 deb -> dpkg-deb 解包。"""
import gzip
import io
import os
import platform
import re
import subprocess
import sys
import urllib.request

ROOT = os.path.expanduser("~/.local/chromelibs")
DEB_DIR = "/tmp/debs"
REPO = "https://deb.debian.org/debian"

# 自动匹配 Debian 仓库的架构目录名（aarch64->arm64, x86_64->amd64）
ARCH = {"aarch64": "arm64", "x86_64": "amd64"}.get(platform.machine(), platform.machine())
INDEX_URL = f"{REPO}/dists/bookworm/main/binary-{ARCH}/Packages.gz"

SEED = [
    "libnss3", "libnspr4", "libdbus-1-3", "libatk1.0-0", "libatk-bridge2.0-0",
    "libcups2", "libxcomposite1", "libxdamage1", "libxfixes3", "libxrandr2",
    "libgbm1", "libdrm2", "libxkbcommon0", "libasound2", "libatspi2.0-0",
    "libpango-1.0-0", "libcairo2", "libexpat1",
]

def parse_index():
    print("下载 Packages 索引...")
    with urllib.request.urlopen(INDEX_URL, timeout=60) as r:
        data = gzip.decompress(r.read()).decode("utf-8", "replace")
    pkgs = {}
    for block in data.split("\n\n"):
        entry = {}
        key = None
        for line in block.splitlines():
            if line.startswith(" ") and key:
                entry[key] += " " + line.strip()
            elif ":" in line:
                key, val = line.split(":", 1)
                entry[key] = val.strip()
        if "Package" in entry and entry.get("Architecture") in (ARCH, "all"):
            pkgs[entry["Package"]] = entry
    return pkgs

DEP_RE = re.compile(r"([a-z0-9][a-z0-9+.-]+)(?::[a-z0-9]+)?(?:\s*\(([^)]*)\))?")

def dep_names(field):
    out = []
    if not field:
        return out
    for alt in field.split(","):
        alt = alt.strip()
        choices = [c.strip() for c in alt.split("|")]
        m = DEP_RE.match(choices[0])
        if m:
            out.append(m.group(1))
    return out

def resolve(pkgs):
    queue = list(SEED)
    seen = set()
    picked = []
    while queue:
        name = queue.pop(0)
        if name in seen:
            continue
        seen.add(name)
        entry = pkgs.get(name)
        if not entry:
            print(f"  跳过(仓库无此包): {name}")
            continue
        picked.append(name)
        for dep in dep_names(entry.get("Depends", "")) + dep_names(entry.get("Pre-Depends", "")):
            if dep not in seen and dep in pkgs:
                queue.append(dep)
    return picked

def download_and_extract(pkgs, names):
    os.makedirs(DEB_DIR, exist_ok=True)
    os.makedirs(ROOT, exist_ok=True)
    for name in names:
        entry = pkgs[name]
        fname = entry["Filename"]
        deb = os.path.join(DEB_DIR, fname.split("/")[-1])
        if not os.path.exists(deb):
            url = f"{REPO}/{fname}"
            print(f"  下载 {name}")
            urllib.request.urlretrieve(url, deb)
        subprocess.run(["dpkg-deb", "-x", deb, ROOT], check=True)
    print(f"解包完成: {ROOT}")

if __name__ == "__main__":
    pkgs = parse_index()
    print(f"索引包数: {len(pkgs)}")
    names = resolve(pkgs)
    print(f"待处理包({len(names)}): {', '.join(names)}")
    download_and_extract(pkgs, names)
