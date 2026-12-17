# -*- coding: utf-8 -*-
"""天猫精灵自定义技能 Webhook 协议适配（纯标准库）。

支持结果类型：播放音乐、播报文本、控制音箱。
请求/响应遵循 AliGenie 技能应用平台的通用 JSON 结构，
字段名以平台文档为准，可在 PLACEHOLDER 处按需微调。
"""

from __future__ import annotations

from typing import Any, Callable, Dict, List, Optional, Tuple

from .library import Library, clean_query

INTENT_PLAY = {"play", "play_music", "播放", "播放歌曲", "播放音乐", "playmusic", "PlayMusic"}
INTENT_NEXT = {"next", "next_track", "下一首", "切歌", "Next"}
INTENT_PREV = {"prev", "previous", "上一首", "Previous"}
INTENT_PAUSE = {"pause", "暂停", "Pause"}
INTENT_STOP = {"stop", "停止", "Stop"}
INTENT_VOLUME = {"volume", "音量", "SetVolume"}


def _parse_slots(raw: Any) -> Dict[str, str]:
    """兼容 slots 为 dict 或 list 两种格式。"""
    out: Dict[str, str] = {}
    if isinstance(raw, dict):
        for k, v in raw.items():
            out[str(k)] = str(v.get("value", "")) if isinstance(v, dict) else str(v)
    elif isinstance(raw, list):
        for item in raw:
            if isinstance(item, dict):
                out[str(item.get("name", ""))] = str(item.get("value", ""))
    return out


def _slots(req: Dict[str, Any]) -> Dict[str, str]:
    """slots 可能在 request.slots 或 request.intent.slots 下。"""
    merged: Dict[str, str] = {}
    merged.update(_parse_slots(req.get("slots")))
    intent = req.get("intent") or {}
    if isinstance(intent, dict):
        merged.update(_parse_slots(intent.get("slots")))
    return merged


def _intent_name(payload: Dict[str, Any]) -> str:
    req = payload.get("request") or {}
    intent = req.get("intent") or {}
    return str(intent.get("name") or req.get("intentName") or req.get("type") or "")


def _query(payload: Dict[str, Any], slots: Dict[str, str]) -> str:
    req = payload.get("request") or {}
    for key in ("query", "utterance", "text", "userQuery"):
        if req.get(key):
            return str(req[key])
    for key in ("song", "music", "name", "keyword", "songName", "query"):
        if slots.get(key):
            return slots[key]
    return ""


def _response(reply: str, result_type: str = "RESULT_VOICE", actions: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    return {
        "returnCode": "0",
        "returnErrorSolution": "",
        "returnMessage": "",
        "returnValue": {
            "reply": reply,
            "resultType": result_type,
            "executeCode": "SUCCESS",
            "msgInfo": "",
            "actions": actions or [{"name": "tts", "type": "tts", "content": {"tts": reply}}],
        },
    }


def handle(
    payload: Dict[str, Any],
    library: Library,
    cfg: Dict[str, Any],
    music_url: Callable[[str], str],
    do_play: Callable[[Any], Tuple[bool, str]],
    do_transport: Callable[[str], Tuple[bool, str]],
    do_volume: Callable[[int], Tuple[bool, str]],
) -> Dict[str, Any]:
    """处理一次技能请求，返回技能协议响应。"""
    req = payload.get("request") or {}
    name = _intent_name(payload)
    slots = _slots(req)
    query = _query(payload, slots)
    default_reply = str(cfg.get("default_reply", "好的"))
    not_found = str(cfg.get("not_found_reply", "没有找到这首歌"))

    if name in INTENT_NEXT:
        ok, _ = do_transport("next")
        return _response("下一首" if ok else "播放控制失败")
    if name in INTENT_PREV:
        ok, _ = do_transport("prev")
        return _response("上一首" if ok else "播放控制失败")
    if name in INTENT_PAUSE:
        ok, _ = do_transport("pause")
        return _response("已暂停" if ok else "播放控制失败")
    if name in INTENT_STOP:
        ok, _ = do_transport("stop")
        return _response("已停止" if ok else "播放控制失败")
    if name in INTENT_VOLUME:
        raw = slots.get("volume") or query
        digits = "".join(ch for ch in str(raw) if ch.isdigit())
        if not digits:
            return _response("请告诉我音量数值")
        ok, _ = do_volume(int(digits))
        return _response(f"音量已调到{digits}" if ok else "音量设置失败")

    if name in INTENT_PLAY or query:
        keyword = clean_query(query) or clean_query(name)
        tracks = library.search(keyword, limit=5)
        if not tracks:
            return _response(not_found)
        track = tracks[0]
        url = music_url(track.id)
        actions = [{
            "name": "music",
            "type": "music",
            "content": {
                "music": [{
                    "name": track.title,
                    "artist": track.artist or "未知歌手",
                    "album": track.album,
                    "url": url,
                    "coverUrl": "",
                }]
            },
        }]
        # 若已选中 DLNA 设备，直接推送到音箱；未选中则仅返回链接
        do_play(track)
        return _response(f"{default_reply}：{track.title}", "RESULT_MUSIC", actions)

    return _response("我没听懂，你可以说播放歌曲加歌名")
