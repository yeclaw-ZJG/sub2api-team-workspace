import hashlib
import hmac
import json
import re
import secrets
import threading
import unicodedata


from config import SECURE
COOKIE = "__Secure-team-portal" if SECURE else "team-portal-local"
COOKIE_PATH = "/workspace/"
SESSION_MAX_AGE = 7 * 24 * 60 * 60
PASSWORD_WORKERS = threading.BoundedSemaphore(3)
DUMMY_HASH = ("0" * 32) + "$" + ("0" * 64)
ERRORS = {
    "PC403": (403, "你无权对该账号执行此操作。"),
    "PC409": (409, "账号申请已在审批中，请等待管理员或人事审批。"),
    "KR401": (403, "只有管理员可以执行此操作。"),
    "KR403": (403, "此账号由管理员预设，请切换到登录。"),
    "KR404": (404, "没有可用的默认 Key，或此 Key 与当前账号不匹配。"),
    "KR409": (409, "这个姓名已有账号，请切换到登录。"),
    "KR410": (409, "状态已变更，请刷新页面。"),
    "KR412": (409, "暂时无法发放默认 Key，请核对员工现有 Key 和默认分组。"),
    "KR414": (409, "此姓名已有默认 Key。"),
    "KR419": (404, "没有找到这位员工。"),
    "KR420": (409, "普通分组暂不可用，无法撤销权限。"),
    "KR421": (409, "当前 Sub2 账号未满足该分组的访问条件。"),
}


class ClientError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


def normalize_name(name):
    if not isinstance(name, str) or len(name) > 128:
        raise ClientError(400, "请输入员工姓名。")
    name = " ".join(part for part in unicodedata.normalize("NFKC", name).split(" ") if part)
    normalized = name.casefold()
    if (
        not 1 <= len(name) <= 50
        or not all(unicodedata.category(char)[0] in "LM" or char in " ·-'" for char in name)
        or not any(unicodedata.category(char).startswith("L") for char in name)
    ):
        raise ClientError(400, "请输入实际使用的员工姓名。")
    return name, normalized


def employee_credentials(payload):
    name, normalized = normalize_name(payload.get("name"))
    return name, normalized, validated_password(payload.get("password"))


def validated_password(password):
    if not isinstance(password, str) or not 10 <= len(password) <= 128:
        raise ClientError(400, "密码需要为 10 至 128 个字符。")
    try:
        password.encode("utf-8")
    except UnicodeEncodeError:
        raise ClientError(400, "密码包含无效字符。") from None
    return password


def derive_password(password, salt):
    if not PASSWORD_WORKERS.acquire(blocking=False):
        raise ClientError(503, "登录服务繁忙，请稍后重试。")
    try:
        return hashlib.scrypt(
            password.encode("utf-8"), salt=salt, n=32768, r=8, p=1, dklen=32, maxmem=64 * 1024 * 1024
        )
    finally:
        PASSWORD_WORKERS.release()


def new_password_hash(password):
    salt = secrets.token_bytes(16)
    return salt.hex() + "$" + derive_password(password, salt).hex()


def verify_password(password, stored):
    salt, expected = (stored or DUMMY_HASH).split("$")
    actual = derive_password(password, bytes.fromhex(salt))
    return hmac.compare_digest(actual, bytes.fromhex(expected)) and stored is not None


def db_value(conn, query, *args):
    return conn.execute(query, args).fetchone()[0]


def state(conn, session_hash):
    return db_value(conn, "SELECT team_requests.state(%s)", session_hash)


def auth_request(handler, path, session, address, connect, digest, can_attempt_login):
    if not can_attempt_login(address):
        raise ClientError(429, "操作过于频繁，请稍等一分钟再试。")
    payload = handler.read_json()
    display_name, name, password = employee_credentials(payload)
    token = secrets.token_urlsafe(32)
    token_hash = digest(token)

    if path in ("/api/register","/api/legacy-register"):
        hashed_password = new_password_hash(password)
        with connect() as conn:
            conn.execute("SELECT team_portal.submit_registration(%s,%s,%s)",(name,display_name,hashed_password))
        msg = "已提交账号申请，管理员或人事通过后即可登录。"
        if path == "/api/legacy-register":
            return handler.json_reply(409,{"error": msg})
        return handler.json_reply(202,{"pending": True,"notice": msg})
    else:
        with connect() as conn:
            hashed_password = db_value(conn, "SELECT team_requests.password_for(%s)", name)
            waiting = None if hashed_password else conn.execute(
                "SELECT * FROM team_portal.registration_status(%s)",(name,)).fetchone()
        if waiting and verify_password(password,waiting[1]):
            if waiting[0]=='pending':
                raise ClientError(*ERRORS["PC409"])
            raise ClientError(403,"账号申请未通过。"+(waiting[2] or "请核对信息后重新申请。"))
        if waiting or not verify_password(password, hashed_password):
            raise ClientError(401, "姓名或密码不正确。")

    with connect() as conn:
        if not db_value(conn, "SELECT team_requests.open_session(%s, %s, %s)", name, hashed_password, token_hash):
            raise ClientError(401, "姓名或密码不正确。")
        result = state(conn, token_hash)
        if session is not None:
            conn.execute("SELECT team_requests.close_session(%s)", (session,))
    handler.json_reply(200, result, (COOKIE, COOKIE_PATH, token, SESSION_MAX_AGE))


def handle_api(handler, path, connect, digest, can_attempt_login):
    command = handler.command
    address = handler.client_ip()
    token = handler.session_token(COOKIE)
    session = digest(token) if token else None
    if path in ("/api/register", "/api/legacy-register", "/api/session") and command == "POST":
        auth_request(handler, path, session, address, connect, digest, can_attempt_login)
        return
    if path == "/api/session" and command == "DELETE":
        if session is not None:
            with connect() as conn:
                conn.execute("SELECT team_requests.close_session(%s)", (session,))
        handler.json_reply(200, {"signed_out": True}, (COOKIE, COOKIE_PATH, "", 0))
        return
    if session is None:
        raise ClientError(401, "请先使用员工账号登录。")
    if path == "/api/password" and command == "PATCH":
        change_password(handler, session, address, connect, can_attempt_login)
        return

    review = re.fullmatch(r"/api/admin/requests/([1-9][0-9]{0,17})", path)
    cookie = None
    with connect() as conn:
        if path == "/api/session" and command == "GET":
            result = state(conn, session)
            conn.execute("SELECT team_requests.renew_session(%s)", (session,))
            cookie = (COOKIE, COOKIE_PATH, token, SESSION_MAX_AGE)
        elif path == "/api/key" and command == "POST":
            result = {"key": db_value(conn, "SELECT team_requests.copy_key(%s, %s::inet)", session, address)}
        elif path == "/api/request" and command == "POST":
            conn.execute("SELECT team_requests.apply(%s)", (session,))
            result = state(conn, session)
        elif review and command == "POST":
            payload = handler.read_json()
            action, reason = payload.get("action"), payload.get("reason", "")
            if action not in ("approve", "reject") or not isinstance(reason, str) or len(reason) > 500:
                raise ClientError(400, "请选择有效的审批操作，拒绝理由最多 500 字。")
            try:
                reason.encode("utf-8")
                if "\x00" in reason:
                    raise UnicodeError
            except UnicodeError:
                raise ClientError(400, "拒绝理由包含无效字符。") from None
            new_key = "sk-" + secrets.token_hex(32) if action == "approve" else None
            conn.execute(
                "SELECT team_portal.review_key(%s, %s, %s, %s, %s)",
                (session, int(review[1]), action, reason.strip(), new_key),
            )
            result = state(conn, session)
        else:
            raise ClientError(404, "接口不存在。")
    handler.json_reply(200, result, cookie)


def change_password(handler, session, address, connect, can_attempt_login):
    if not can_attempt_login(address):
        raise ClientError(429, "操作过于频繁，请稍等一分钟再试。")
    payload = handler.read_json()
    current = validated_password(payload.get("current_password"))
    replacement = validated_password(payload.get("new_password"))
    if current == replacement:
        raise ClientError(400, "新密码需要与当前密码不同。")

    with connect() as conn:
        stored_hash = db_value(conn, "SELECT team_requests.session_password(%s)", session)
    if not verify_password(current, stored_hash):
        raise ClientError(403, "当前密码不正确。")
    replacement_hash = new_password_hash(replacement)
    with connect() as conn:
        conn.execute("SELECT team_requests.change_password(%s, %s, %s)", (session, stored_hash, replacement_hash))
    handler.json_reply(200, {"signed_out": True}, (COOKIE, COOKIE_PATH, "", 0))
