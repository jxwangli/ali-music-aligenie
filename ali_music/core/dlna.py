# -*- coding: utf-8 -*-
"""DLNA/UPnP MediaRenderer 发现与控制（纯标准库）。

天猫精灵在 App 开启 DLNA 后可作为 MediaRenderer 接收推流。
发现失败时可手动添加设备的 description URL。
"""

from __future__ import annotations

import socket
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple
from xml.sax.saxutils import escape as xml_escape

SSDP_ADDR = ("239.255.255.250", 1900)
ST_MR = "urn:schemas-upnp-org:device:MediaRenderer:1"
ST_ROOT = "upnp:rootdevice"
NS = {"u": "urn:schemas-upnp-org:device-1-0", "s": "urn:schemas-upnp-org:service-1-0"}


@dataclass
class Device:
    location: str
    name: str = ""
    host: str = ""
    avt_control: str = ""
    rc_control: Optional[str] = None
    services: Dict[str, str] = field(default_factory=dict)

    def public(self) -> Dict[str, object]:
        return {
            "location": self.location, "name": self.name, "host": self.host,
            "avt_control": self.avt_control, "rc_control": self.rc_control,
        }


def discover(timeout: float = 4.0) -> List[Device]:
    """SSDP M-SEARCH 发现局域网 MediaRenderer。"""
    devices: Dict[str, Device] = {}
    msg = (
        "M-SEARCH * HTTP/1.1\r\n"
        "HOST: 239.255.255.250:1900\r\n"
        'MAN: "ssdp:discover"\r\n'
        "MX: 3\r\n"
        f"ST: {ST_MR}\r\n"
        "\r\n"
    ).encode("ascii")
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.settimeout(1.0)
    try:
        for _ in range(2):
            try:
                sock.sendto(msg, SSDP_ADDR)
            except OSError:
                break
        import time
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                data, _ = sock.recvfrom(65535)
            except socket.timeout:
                continue
            except OSError:
                break
            location = ""
            for line in data.decode("utf-8", "ignore").splitlines():
                if line.lower().startswith("location:"):
                    location = line.split(":", 1)[1].strip()
                    break
            if not location or location in devices:
                continue
            dev = parse_description(location)
            if dev:
                devices[location] = dev
    finally:
        sock.close()
    return list(devices.values())


def parse_description(location: str) -> Optional[Device]:
    """拉取设备描述 XML，提取friendlyName与控制地址。"""
    try:
        with urllib.request.urlopen(location, timeout=4) as resp:
            raw = resp.read(512 * 1024)
    except (urllib.error.URLError, OSError, ValueError):
        return None
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return None

    def find_text(path: str) -> str:
        node = root.find(path, NS)
        return (node.text or "").strip() if node is not None else ""

    base = location.rsplit("/", 1)[0]
    name = find_text("u:device/u:friendlyName") or "未命名设备"
    host = ""
    try:
        from urllib.parse import urlsplit
        host = urlsplit(location).hostname or ""
    except ValueError:
        pass

    avt = ""
    rc = None
    services: Dict[str, str] = {}
    for svc in root.findall(".//s:service", NS):
        stype_node = svc.find("s:serviceType", NS)
        ctrl_node = svc.find("s:controlURL", NS)
        if stype_node is None or ctrl_node is None:
            continue
        stype = (stype_node.text or "").strip()
        ctrl = (ctrl_node.text or "").strip()
        if not stype or not ctrl:
            continue
        url = ctrl if ctrl.startswith("http") else base.rstrip("/") + "/" + ctrl.lstrip("/")
        services[stype] = url
        if stype.startswith("urn:schemas-upnp-org:service:AVTransport"):
            avt = url
        elif stype.startswith("urn:schemas-upnp-org:service:RenderingControl"):
            rc = url
    if not avt:
        return None
    return Device(location=location, name=name, host=host, avt_control=avt, rc_control=rc, services=services)


def add_manual(location: str) -> Tuple[bool, str]:
    """手动添加设备描述地址，返回 (是否成功, 信息)。"""
    if not location.startswith(("http://", "https://")):
        return False, "地址必须以 http:// 或 https:// 开头"
    dev = parse_description(location)
    if not dev:
        return False, "无法读取设备描述或该设备不支持 AVTransport"
    return True, f"已发现 {dev.name}"


def _soap(control_url: str, service_type: str, action: str, params: Dict[str, str]) -> Tuple[bool, str]:
    args = "".join(f"<{k}>{xml_escape(str(v))}</{k}>" for k, v in params.items())
    body = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
        's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
        "<s:Body>"
        f'<u:{action} xmlns:u="{service_type}">{args}</u:{action}>'
        "</s:Body></s:Envelope>"
    ).encode("utf-8")
    req = urllib.request.Request(
        control_url, data=body, method="POST",
        headers={
            "Content-Type": 'text/xml; charset="utf-8"',
            "SOAPACTION": f'"{service_type}#{action}"',
            "User-Agent": "ali-music/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=6) as resp:
            text = resp.read(64 * 1024).decode("utf-8", "ignore")
        if "<s:Fault>" in text or "< Fault>" in text:
            return False, "设备返回 SOAP Fault"
        return True, "ok"
    except urllib.error.HTTPError as e:
        detail = e.read(4096).decode("utf-8", "ignore")
        if "<s:Fault>" in detail:
            return False, "设备返回 SOAP Fault"
        return False, f"HTTP {e.code}"
    except (urllib.error.URLError, OSError, ValueError) as e:
        return False, str(e)


AVT = "urn:schemas-upnp-org:service:AVTransport:1"
RCS = "urn:schemas-upnp-org:service:RenderingControl:1"


def build_didl(title: str, artist: str, url: str) -> str:
    """构造 DIDL-Lite 元数据并做 XML 转义。"""
    inner = (
        '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" '
        'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">'
        '<item id="0" parentID="-1" restricted="1">'
        f"<dc:title>{xml_escape(title)}</dc:title>"
        f"<dc:creator>{xml_escape(artist or '未知')}</dc:creator>"
        "<upnp:class>object.item.audioItem.musicTrack</upnp:class>"
        f'<res protocolInfo="http-get:*:audio/mpeg:*">{xml_escape(url)}</res>'
        "</item></DIDL-Lite>"
    )
    return xml_escape(inner, {'"': "&quot;"})


def set_url(dev: Device, url: str, title: str, artist: str) -> Tuple[bool, str]:
    return _soap(dev.avt_control, AVT, "SetAVTransportURI", {
        "InstanceID": "0",
        "CurrentURI": url,
        "CurrentURIMetaData": build_didl(title, artist, url),
    })


def transport(dev: Device, action: str) -> Tuple[bool, str]:
    mapping = {"play": "Play", "pause": "Pause", "stop": "Stop", "next": "Next", "prev": "Previous"}
    if action not in mapping:
        return False, f"不支持的动作: {action}"
    params = {"InstanceID": "0"}
    if action == "play":
        params["Speed"] = "1"
    return _soap(dev.avt_control, AVT, mapping[action], params)


def set_volume(dev: Device, value: int) -> Tuple[bool, str]:
    if not dev.rc_control:
        return False, "该设备不支持 RenderingControl 音量控制"
    value = max(0, min(100, int(value)))
    return _soap(dev.rc_control, RCS, "SetVolume", {
        "InstanceID": "0", "Channel": "Master", "DesiredVolume": str(value),
    })
