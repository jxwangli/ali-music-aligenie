# -*- coding: utf-8 -*-
"""音乐库：扫描、索引与检索。零第三方依赖。"""

from __future__ import annotations

import difflib
import hashlib
import os
import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Dict, Iterable, List, Optional, Tuple

PUNCT_RE = re.compile(r"[\s_\-\—–·.、,，'\"“”‘’()（）\[\]【】!！?？:：;；]+")
PLAY_PREFIXES = (
    "播放本地歌曲", "播放本地音乐", "播放歌曲", "播放音乐", "播放",
    "来一首", "来首", "放一首", "放首", "点一首", "点首",
    "我要听", "我想听", "听一下", "听一首",
)
TRAIL_WORDS = ("的歌", "这首歌", "歌曲", "音乐", "歌")


def norm(text: str) -> str:
    """归一化：兼容全角/半角、去标点、转小写。"""
    text = unicodedata.normalize("NFKC", text or "")
    text = PUNCT_RE.sub("", text)
    return text.strip().lower()


def clean_query(query: str) -> str:
    """去掉语音指令常见前后缀，得到搜索关键词。"""
    q = unicodedata.normalize("NFKC", query or "").strip()
    changed = True
    while changed:
        changed = False
        low = q.lower()
        for p in PLAY_PREFIXES:
            if low.startswith(p.lower()):
                q = q[len(p):].strip()
                changed = True
                break
        for w in TRAIL_WORDS:
            if low.endswith(w) and len(q) > len(w):
                q = q[:-len(w)].strip()
                changed = True
                break
    return norm(q)


def stable_id(path: str) -> str:
    return hashlib.md5(os.path.normpath(path).encode("utf-8")).hexdigest()[:16]


def _split_title_artist(stem: str) -> Tuple[str, str]:
    """从 '歌手 - 歌名' 形式的文件名解析歌手与歌名。"""
    for sep in (" - ", " – ", " — ", " -", "- "):
        if sep in stem:
            a, b = stem.split(sep, 1)
            a, b = a.strip(), b.strip()
            if a and b:
                if re.fullmatch(r"\d{1,3}", a):
                    return b, ""
                return b, a
    return stem, ""


@dataclass
class Track:
    id: str
    path: str
    filename: str
    title: str
    artist: str
    album: str
    ext: str
    size: int
    playlist: str
    norm_title: str = field(default="", repr=False)
    norm_artist: str = field(default="", repr=False)
    norm_file: str = field(default="", repr=False)

    def public(self) -> Dict[str, Any]:
        return {
            "id": self.id, "title": self.title, "artist": self.artist,
            "album": self.album, "playlist": self.playlist,
            "ext": self.ext, "size": self.size,
        }


class Library:
    def __init__(self, root: str, exts: Iterable[str], playlist_by_folder: bool = True):
        self.root = os.path.abspath(root)
        self.exts = {e.lower() for e in exts}
        self.playlist_by_folder = playlist_by_folder
        self.tracks: List[Track] = []

    def rescan(self) -> int:
        tracks: List[Track] = []
        if os.path.isdir(self.root):
            for dirpath, dirnames, filenames in os.walk(self.root):
                dirnames.sort()
                for fn in sorted(filenames):
                    ext = os.path.splitext(fn)[1].lower()
                    if ext not in self.exts:
                        continue
                    full = os.path.join(dirpath, fn)
                    rel = os.path.relpath(full, self.root)
                    parts = rel.split(os.sep)
                    playlist = parts[0] if len(parts) > 1 and self.playlist_by_folder else "全部"
                    stem = os.path.splitext(fn)[0]
                    title, artist = _split_title_artist(stem)
                    try:
                        size = os.path.getsize(full)
                    except OSError:
                        size = 0
                    tracks.append(Track(
                        id=stable_id(full), path=full, filename=fn,
                        title=title or stem, artist=artist, album=playlist,
                        ext=ext.lstrip("."), size=size, playlist=playlist,
                        norm_title=norm(title), norm_artist=norm(artist),
                        norm_file=norm(stem),
                    ))
        self.tracks = tracks
        return len(tracks)

    def search(self, query: str, limit: int = 50) -> List[Track]:
        q = clean_query(query)
        if not q:
            return self.tracks[:limit]
        scored = []
        for t in self.tracks:
            score = self._score(q, t)
            if score > 0:
                scored.append((score, t))
        scored.sort(key=lambda x: (-x[0], x[1].title))
        return [t for _, t in scored[:limit]]

    @staticmethod
    def _score(q: str, t: Track) -> float:
        best = 0.0
        if t.norm_title == q:
            best = max(best, 120.0)
        elif q and q in t.norm_title:
            best = max(best, 100.0 - min(len(t.norm_title), 50) * 0.1)
        if t.norm_artist and t.norm_artist == q:
            best = max(best, 90.0)
        elif t.norm_artist and q in t.norm_artist:
            best = max(best, 70.0)
        if q and q in t.norm_file:
            best = max(best, 60.0)
        if t.norm_title and q:
            ratio = difflib.SequenceMatcher(None, q, t.norm_title).ratio()
            if ratio >= 0.6:
                best = max(best, 50.0 * ratio)
        return best

    def playlists(self) -> List[Dict[str, Any]]:
        counts: Dict[str, int] = {}
        for t in self.tracks:
            counts[t.playlist] = counts.get(t.playlist, 0) + 1
        return [{"name": k, "count": v} for k, v in sorted(counts.items())]

    def by_id(self, tid: str) -> Optional[Track]:
        for t in self.tracks:
            if t.id == tid:
                return t
        return None

    def by_playlist(self, name: str, limit: int = 200) -> List[Track]:
        return [t for t in self.tracks if t.playlist == name][:limit]
