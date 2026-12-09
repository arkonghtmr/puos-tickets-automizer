#!/usr/bin/env python3
import io
import json
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path


def read_msg():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0 or msg_len > 1048576:
        raise ValueError("Invalid message length")
    data = sys.stdin.buffer.read(msg_len)
    return json.loads(data.decode("utf-8"))


def send_msg(obj):
    encoded = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def main():
    try:
        req = read_msg()
        if not req:
            return
        action = req.get("action")
        if action == "ping":
            send_msg({"ok": True, "ready": True})
            return
        if action != "update":
            send_msg({"ok": False, "error": "Unknown action"})
            return

        script_dir = Path(__file__).resolve().parent
        target_file = script_dir / "target_dir.txt"
        if target_file.exists():
            base_dir = Path(target_file.read_text(encoding="utf-8").strip())
        else:
            base_dir = script_dir.parent
        current_dir = base_dir / "current"
        cfg = {}
        cfg_path = current_dir / "github.json"
        if cfg_path.exists():
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))

        repo = (req.get("repo") or cfg.get("repo") or "").strip()
        branch = (req.get("branch") or cfg.get("branch") or "main").strip() or "main"
        sub_path = (req.get("path") or cfg.get("path") or "current").strip("/")

        if not repo or "/" not in repo:
            raise RuntimeError("Repository not configured")

        zip_url = f"https://github.com/{repo}/archive/refs/heads/{branch}.zip"
        try:
            with urllib.request.urlopen(zip_url, timeout=30) as resp:
                zip_bytes = resp.read()
        except Exception:
            # Резерв через системный curl (использует системные SSL-сертификаты macOS)
            zip_bytes = subprocess.check_output(["curl", "-fsSL", "--max-time", "30", zip_url])

        with tempfile.TemporaryDirectory(prefix="puos_upd_") as tmp:
            tmp_path = Path(tmp)
            with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
                zf.extractall(tmp_path)
            roots = [p for p in tmp_path.iterdir() if p.is_dir()]
            if not roots:
                raise RuntimeError("Archive root directory not found")
            src_dir = roots[0] / sub_path if sub_path else roots[0]
            if not (src_dir / "manifest.json").exists():
                raise RuntimeError("manifest.json not found in archive")

            current_dir.mkdir(parents=True, exist_ok=True)
            for item in src_dir.iterdir():
                dst = current_dir / item.name
                if item.is_dir():
                    if dst.exists():
                        shutil.rmtree(dst)
                    shutil.copytree(item, dst)
                else:
                    shutil.copy2(item, dst)

        new_ver = json.loads((current_dir / "manifest.json").read_text(encoding="utf-8")).get("version", "")
        send_msg({"ok": True, "version": new_ver})
    except PermissionError as exc:
        send_msg({
            "ok": False,
            "error": f"Нет доступа к папке расширения ({exc}). На macOS выдайте браузеру «Доступ к диску» или перенесите папку из «Документы».",
        })
    except Exception as exc:
        send_msg({"ok": False, "error": str(exc)})


if __name__ == "__main__":
    main()
