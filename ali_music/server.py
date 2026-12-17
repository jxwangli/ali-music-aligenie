# -*- coding: utf-8 -*-
"""天猫精灵本地音乐服务（对标 XiaoMusic）。

纯 Python 标准库实现，零第三方依赖。
启动: python server.py
"""

from __future__ import annotations

import json
import mimetypes
import os
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, unquote, urlsplit

BASE_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE_DIR))

from core import aligenie, dlna  # noqa: E402
from core.library import Library, Track  # noqa: E402

CONFIG_PATH = BASE_DIR / "config.json"
WEB_DIR = BASE_DIR / "web"

MIME_MAP = {
    ".mp3": "audio/mpeg", ".flac": "audio/flac", ".wav": "audio/wav",
    ".m4a": "audio/mp4", ".ape": "audio/x-ape", ".ogg": "audio/ogg",
    ".aac": "audio/aac",
}


def load_config() -> Dict[str, Any]:
    with open(CONFIG_PATH, "r", encoding="utf-8") as f:
        return json.load(f)


def local_ip() -> str:
    """取本机局域网 IP（不出包，仅路由表探测）。"""
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("223.5.5.5", 80))
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


class App:
    def __init__(self, cfg: Dict[str, Any]):
        self.cfg = cfg
        self.music_root = BASE_DIR / str(cfg.get("music_dir", "music"))
        self.music_root.mkdir(parents=True, exist_ok=True)
        self.library = Library(
            str(self.music_root),
            cfg.get("scan_extensions", [".mp3", ".flac", ".wav"]),
            bool(cfg.get("playlist_by_folder", True)),
        )
        self.library.rescan()
        self.current: Optional[Track] = None
        self.device: Optional[dlna.Device] = None
        self.devices: List[dlna.Device] = []
        self.playing = False
        self.volume = 50
        self.started = time.time()
        self.lock = threading.Lock()
        self.ip = str(cfg.get("server", {}).get("advertise_ip") or local_ip())
        self.token = str(cfg.get("server", {}).get("token") or "")

    def music_url(self, track_id: str) -> str:
        """生成音箱可访问的音频地址。公网模式用 public_base_url。"""
        base = str(self.cfg.get("server", {}).get("public_base_url") or "").strip()
        if not base:
            port = self.cfg.get("server", {}).get("port", 8090)
            base = f"http://{self.ip}:{port}"
        return f"{base.rstrip('/')}/stream/{track_id}"

    def play_track(self, track: Track) -> Tuple[bool, str]:
        with self.lock:
            self.current = track
        if not self.device:
            return False, "未选择音箱（仅更新了播放列表）"
        url = self.music_url(track.id)
        ok, msg = dlna.set_url(self.device, url, track.title, track.artist)
        if ok:
            ok, msg = dlna.transport(self.device, "play")
        self.playing = ok
        return ok, msg

    def transport(self, action: str) -> Tuple[bool, str]:
        if not self.device:
            return False, "未选择音箱"
        ok, msg = dlna.transport(self.device, action)
        if ok:
            self.playing = action == "play"
        return ok, msg

    def set_volume(self, value: int) -> Tuple[bool, str]:
        if not self.device:
            return False, "未选择音箱"
        ok, msg = dlna.set_volume(self.device, value)
        if ok:
            self.volume = max(0, min(100, value))
        return ok, msg

    def status(self) -> Dict[str, Any]:
        return {
            "ok": True,
            "tracks": len(self.library.tracks),
            "device": self.device.public() if self.device else None,
            "current": self.current.public() if self.current else None,
            "playing": self.playing,
            "volume": self.volume,
            "ip": self.ip,
            "music_url_mode": "public" if self.cfg.get("server", {}).get("public_base_url") else "lan",
            "uptime": int(time.time() - self.started),
        }

    def discover(self) -> List[Dict[str, Any]]:
        self.devices = dlna.discover(float(self.cfg.get("dlna", {}).get("discover_timeout", 4)))
        keywords = [k.lower() for k in self.cfg.get("dlna", {}).get("prefer_keywords", [])]
        self.devices.sort(key=lambda d: 0 if any(k in d.name.lower() for k in keywords) else 1)
        return [d.public() for d in self.devices]

    def select_device(self, location: str) -> Tuple[bool, str, Optional[Dict[str, Any]]]:
        target = next((d for d in self.devices if d.location == location), None)
        if not target:
            ok, _ = dlna.add_manual(location)
            if not ok:
                return False, "设备不可用", None
            target = dlna.parse_description(location)
            if target:
                self.devices.append(target)
        if not target:
            return False, "设备不可用", None
        self.device = target
        return True, f"已选择 {target.name}", target.public()


APP: App


class Handler(BaseHTTPRequestHandler):
    server_version = "AliMusic/1.0"

    def log_message(self, fmt: str, *args: Any) -> None:
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    # ---------- helpers ----------
    def _json(self, data: Any, code: int = 200) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _text(self, text: str, code: int = 200, ctype: str = "text/plain; charset=utf-8") -> None:
        body = text.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        if not APP.token:
            return True
        q = parse_qs(urlsplit(self.path).query)
        supplied = self.headers.get("X-Token") or (q.get("token", [None]) or [None])[0]
        return supplied == APP.token

    def _body_json(self) -> Dict[str, Any]:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            return {}
        if length <= 0 or length > 2 * 1024 * 1024:
            return {}
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            return data if isinstance(data, dict) else {}
        except (ValueError, UnicodeDecodeError):
            return {}

    # ---------- routes ----------
    def do_GET(self) -> None:
        parts = urlsplit(self.path)
        path = unquote(parts.path)
        query = parse_qs(parts.query)

        if path in ("/", "/index.html"):
            return self._serve_web()
        if path == "/api/status":
            return self._json(APP.status())
        if not self._authorized():
            return self._json({"ok": False, "error": "token 无效"}, 401)
        if path == "/api/tracks":
            q = (query.get("q", [""]) or [""])[0]
            playlist = (query.get("playlist", [""]) or [""])[0]
            if playlist:
                from core.library import clean_query
                tracks = APP.library.by_playlist(playlist)
                if q:
                    kw = clean_query(q)
                    tracks = [t for t in tracks if kw in t.norm_title or kw in t.norm_file]
            else:
                tracks = APP.library.search(q, limit=500)
            return self._json({"ok": True, "tracks": [t.public() for t in tracks]})
        if path == "/api/playlists":
            return self._json({"ok": True, "playlists": APP.library.playlists()})
        if path == "/api/devices":
            return self._json({"ok": True, "devices": APP.discover()})
        if path.startswith("/stream/"):
            return self._serve_stream(path[len("/stream/"):])
        return self._json({"ok": False, "error": "not found"}, 404)

    def do_POST(self) -> None:
        parts = urlsplit(self.path)
        path = parts.path
        body = self._body_json()

        if path == APP.cfg.get("ali_genie", {}).get("path", "/aligenie"):
            return self._handle_aligenie(body)
        if not self._authorized():
            return self._json({"ok": False, "error": "token 无效"}, 401)
        if path == "/api/rescan":
            n = APP.library.rescan()
            return self._json({"ok": True, "count": n})
        if path == "/api/device/select":
            ok, msg, dev = APP.select_device(str(body.get("location", "")))
            return self._json({"ok": ok, "msg": msg, "device": dev})
        if path == "/api/play":
            tid = str(body.get("id", ""))
            q = str(body.get("q", ""))
            track = APP.library.by_id(tid) if tid else (APP.library.search(q, limit=1) or [None])[0]
            if not track:
                return self._json({"ok": False, "error": "未找到曲目"})
            ok, msg = APP.play_track(track)
            return self._json({"ok": ok, "msg": msg, "track": track.public(), "url": APP.music_url(track.id)})
        if path == "/api/transport":
            ok, msg = APP.transport(str(body.get("action", "")))
            return self._json({"ok": ok, "msg": msg})
        if path == "/api/volume":
            try:
                value = int(body.get("value", 0))
            except (TypeError, ValueError):
                return self._json({"ok": False, "error": "音量需为整数"})
            ok, msg = APP.set_volume(value)
            return self._json({"ok": ok, "msg": msg})
        return self._json({"ok": False, "error": "not found"}, 404)

    def _handle_aligenie(self, body: Dict[str, Any]) -> None:
        if not APP.cfg.get("ali_genie", {}).get("enabled", True):
            return self._json({"ok": False, "error": "技能未启用"}, 403)
        result = aligenie.handle(
            body, APP.library, APP.cfg.get("ali_genie", {}),
            APP.music_url, APP.play_track, APP.transport, APP.set_volume,
        )
        return self._json(result)

    def _serve_web(self) -> None:
        target = WEB_DIR / "index.html"
        if not target.exists():
            return self._text("Web 控制台缺失", 500)
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _serve_stream(self, track_id: str) -> None:
        track = APP.library.by_id(track_id)
        if not track or not os.path.isfile(track.path):
            return self._text("曲目不存在", 404)
        ctype = MIME_MAP.get(track.ext.lower()) or mimetypes.guess_type(track.filename)[0] or "application/octet-stream"
        size = os.path.getsize(track.path)
        range_header = self.headers.get("Range", "")
        start, end = 0, size - 1
        code = 200
        if range_header.startswith("bytes="):
            try:
                spec = range_header[6:].split("-")
                if spec[0]:
                    start = int(spec[0])
                if len(spec) > 1 and spec[1]:
                    end = int(spec[1])
                if start >= size or end >= size or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.end_headers()
                    return
                code = 206
            except (ValueError, IndexError):
                start, end = 0, size - 1
        length = end - start + 1
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(length))
        if code == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        try:
            with open(track.path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(64 * 1024, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass


def main() -> None:
    global APP
    cfg = load_config()
    APP = App(cfg)
    port = int(cfg.get("server", {}).get("port", 8090))
    host = str(cfg.get("server", {}).get("host", "0.0.0.0"))
    server = ThreadingHTTPServer((host, port), Handler)
    print(f"曲目: {len(APP.library.tracks)}  本机IP: {APP.ip}")
    print(f"Web 控制台: http://{APP.ip}:{port}/")
    print(f"技能回调:   http://{APP.ip}:{port}{cfg.get('ali_genie', {}).get('path', '/aligenie')}")
    if APP.token:
        print("鉴权: 已开启（token）")
    else:
        print("鉴权: 未开启（请勿直接暴露到公网）")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
