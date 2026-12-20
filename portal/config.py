"""Shared settings for the private services. No secrets or fallback production host."""
import http.client
import os
import re
from pathlib import Path
from urllib.parse import urlsplit


def endpoint(value, public=False):
    url = urlsplit(value)
    if (not value.isascii() or re.search(r"[\s\\?#]", value) or url.scheme not in ("http", "https")
            or not url.hostname or url.username is not None or url.password is not None or url.port == 0
            or url.path or not re.fullmatch(r"[a-zA-Z0-9_.:-]+|\[[a-fA-F0-9:]+\](?::\d+)?", url.netloc)):
        raise ValueError("请填写不带路径、凭据或尾斜杠的 HTTP(S) 根地址。")
    if public and url.scheme == "http" and url.hostname not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("正式 PUBLIC_ORIGIN 必须使用 HTTPS。")
    return url


ORIGIN = os.environ["PUBLIC_ORIGIN"]
SECURE = endpoint(ORIGIN, True).scheme == "https"
UPSTREAM = endpoint(os.environ["SUB2_API"])
BRAND = os.getenv("COMPANY_NAME", "企业工作台").strip()
if not BRAND or len(BRAND) > 40 or not BRAND.isprintable():
    raise ValueError("请设置 1 至 40 字的 COMPANY_NAME。")
IMAGE_GROUP = int(os.environ.get("IMAGE_GROUP_ID") or 0) or None
if ORIGIN.rstrip('/').lower()==os.environ["SUB2_API"].rstrip('/').lower():
    raise ValueError('SUB2_API 应指向内网 Sub2，不能指向工作台自身。')
if os.environ.get("PGPASSWORD_FILE"):
    os.environ["PGPASSWORD"] = Path(os.environ["PGPASSWORD_FILE"]).read_text("utf-8").rstrip("\r\n")


def upstream(timeout=15):
    kind = http.client.HTTPSConnection if UPSTREAM.scheme == "https" else http.client.HTTPConnection
    return kind(UPSTREAM.hostname, UPSTREAM.port, timeout=timeout)
