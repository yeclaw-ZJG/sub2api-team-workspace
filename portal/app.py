import hashlib
import ipaddress
import json
import os
import re
import secrets
import threading
import time
from collections import OrderedDict, deque
from http import HTTPStatus
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import psycopg
from config import BRAND, ORIGIN, SECURE
import staff
import portal
import accounting
import embedded
import catalog
import model_access
from decimal import Decimal
from uuid import UUID
from datetime import date
from urllib.parse import parse_qs


def encode(value):
    if isinstance(value,Decimal):
        return float(value)
    if isinstance(value,date):
        return value.isoformat()
    if isinstance(value,UUID):
        return str(value)
    raise TypeError(type(value).__name__)



COOKIE = staff.COOKIE
WEB = Path(__file__).parent / "web"
ASSETS = {name:mime for mime,names in [
    ("text/html; charset=utf-8",["index.html"]),
    ("text/javascript; charset=utf-8",["main.js","tools.js","retro.js","reports.js","members.js","model-access.js"]),
    ("text/css; charset=utf-8",["main.css","retro.css","members.css","model-access.css"]),
    ("image/svg+xml",["mark.svg","prism.svg"])
] for name in names}
DB_ERRORS = {
    "KS400": (400, "请求参数无效。"),
    "KS401": (401, "登录已失效，请用当前有效的 API Key 重新登录。"),
    "KS403": (403, "此分组不在你的可选范围内。"),
    "KS404": (404, "此 Key 不存在或不属于你。"),
    "KS405": (403, "默认 Key 无法删除。"),
    "KS406": (403, "当前账号没有新建子 Key 的权限。"),
    "KS409": (409, "每人最多拥有 3 个 Key，请切换现有 Key 的分组。"),
    "KS412": (409, "原始 Key 设置了额度或速率限制，请联系管理员创建额外 Key。"),
}

login_attempts = OrderedDict()
login_lock = threading.Lock()
db_slots = threading.BoundedSemaphore(12)


def can_attempt_login(address):
    now = time.monotonic()
    with login_lock:
        attempts = login_attempts.setdefault(address, deque())
        login_attempts.move_to_end(address)
        if len(login_attempts) > 4096:
            login_attempts.popitem(last=False)
        while attempts and now - attempts[0] >= 60:
            attempts.popleft()
        if len(attempts) >= 15:
            return False
        attempts.append(now)
        return True


def connect():
    return psycopg.connect(
        connect_timeout=3,
        options="-c statement_timeout=5000 -c lock_timeout=2000 -c timezone=Asia/Shanghai",
    )


def digest(token):
    return hashlib.sha256(token.encode("ascii")).digest()


ClientError = staff.ClientError


class Handler(BaseHTTPRequestHandler):
    server_version = "TeamWorkspace"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(8)

    def log_message(self, fmt, *args):
        pass

    def reply(self, status, data, content_type, cookie=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; "
            "connect-src 'self'; frame-src 'self'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
        )
        if cookie is not None:
            name, path, token, max_age = cookie
            self.send_header(
                "Set-Cookie",
                f"{name}={token}; Path={path}; Max-Age={max_age}; HttpOnly; SameSite=Strict" + ("; Secure" if SECURE else ""),
            )
        self.end_headers()
        self.wfile.write(data)

    def json_reply(self, status, data, cookie=None):
        self.reply(status, json.dumps(data, ensure_ascii=False, default=encode).encode(), "application/json; charset=utf-8", cookie)

    def read_json(self, max_bytes=4096):
        if self.headers.get_content_type() != "application/json":
            raise ClientError(415, "请求需要使用 JSON 格式。")
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if not 0 < length <= max_bytes:
                raise ValueError
            body = json.loads(self.rfile.read(length))
            if not isinstance(body, dict):
                raise ValueError
            return body
        except (ValueError, UnicodeDecodeError):
            raise ClientError(400, "请求参数无效。") from None

    def client_ip(self):
        try:
            addr = ipaddress.ip_address(self.headers.get("X-Selfserve-Client-IP", self.client_address[0]))
            return str(getattr(addr, "ipv4_mapped", None) or addr)
        except ValueError:
            raise ClientError(400, "无法验证请求来源。") from None

    def session_token(self, name=COOKIE):
        cookie = SimpleCookie()
        cookie.load(self.headers.get("Cookie", ""))
        token = cookie[name].value if name in cookie else ""
        return token if re.fullmatch(r"[A-Za-z0-9_-]{43}", token) else None

    def do_GET(self):
        self.dispatch()

    def do_HEAD(self):
        self.dispatch()

    def do_POST(self):
        self.dispatch()

    def do_PATCH(self):
        self.dispatch()

    def do_DELETE(self):
        self.dispatch()


    def dispatch(self):
        parts=urlsplit(self.path)
        path=parts.path
        if self.command=='GET':
            if path=='/config.js':
                content='window.workspaceName='+json.dumps(BRAND,ensure_ascii=True)+';'
                return self.reply(200,content.encode(),'text/javascript; charset=utf-8')
            if path=='/healthz':
                try:
                    with accounting.db() as c:
                        row=portal.one(c,"SELECT refreshed IS NOT NULL AND refreshed>now()-interval '2 minutes' AS ready FROM progress")
                    return self.json_reply(200 if row['ready'] else 503,{'ready':row['ready']})
                except psycopg.Error:
                    return self.json_reply(503,{'ready':False})
            name='index.html' if path.rstrip('/') in ('','/limit','/projects','/keys','/chat','/studio','/retro','/access','/model-access','/audit','/roles','/account','/approvals','/reports','/members') else path[1:]
            if name in ASSETS:
                return self.reply(200,(WEB/name).read_bytes(),ASSETS[name])
        pool=embedded.APP_SLOTS if path.startswith('/embed/') else db_slots
        if not pool.acquire(False):
            return self.json_reply(503,{"error":"当前请求较多，请稍后重试。"})
        try:
            if self.command not in ('HEAD','GET') and self.headers.get('Origin')!=ORIGIN:
                raise ClientError(403,"请从当前页面提交操作。")
            if path in ('/api/session','/api/register','/api/legacy-register','/api/password','/api/request','/api/key') or re.fullmatch(r'/api/admin/requests/[0-9]+',path):
                return staff.handle_api(self,path,connect,digest,can_attempt_login)
            token=self.session_token()
            if not token:
                raise ClientError(401,"请先登录员工账号。")
            s=digest(token)
            if path.startswith('/embed/'):
                return embedded.frame(self,parts,s)
            with accounting.db() as c:
                if self.command=='GET':
                    c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
                u=portal.check(c,s)
                if path=='/api/overview' and self.command=='GET':
                    result=portal.summary(c,u,s)
                elif path=='/api/model-access' or path.startswith('/api/model-access/'):
                    model_access.authorize(u)
                    company=path=='/api/model-access/defaults'
                    if self.command=='GET' and (company or path=='/api/model-access'):
                        result=model_access.overview(c,u,s,company=company)
                    elif self.command=='POST' and (company or path=='/api/model-access/save'):
                        result=model_access.save(c,s,self.read_json(),company=company)
                    else:
                        raise ClientError(404,'功能已更新，请刷新页面。')
                elif path=='/api/models' and self.command=='POST':
                    chosen=portal.number(self.read_json().get('id'))
                    selection=catalog.resolve(c,s,self.client_ip(),chosen)
                elif path=='/api/tool-usage' and self.command=='GET':
                    result=portal.tool_usage(c,u,s)
                elif path=='/api/statement' and self.command=='GET':
                    result=portal.statement(c,u,parse_qs(parts.query,keep_blank_values=True))
                elif path=='/api/members' and self.command=='GET':
                    portal.require(u['company'])
                    result=portal.one(c,'SELECT members(%s) AS data',s)['data']
                elif path=='/api/members/remove' and self.command=='POST':
                    portal.require(u['company'])
                    d=self.read_json()
                    n=portal.one(c,'SELECT remove_member(%s,%s,%s,%s) AS n',s,portal.text(d.get('employee')),
                            portal.text(d.get('version')),portal.text(d.get('confirm')))['n']
                    result={'notice':f'账号已移除，已删除 {n} 把 Key。'}
                elif path=='/api/retro' and self.command=='GET':
                    result=portal.retro(c,u,parse_qs(parts.query).get('project',[''])[0])
                elif path=='/api/role' and self.command=='POST':
                    portal.require(u['admin'])
                    d=self.read_json()
                    portal.valid(type(d.get('enabled')) is bool)
                    portal.valid(d.get('role') in ('leader','hr'))
                    c.execute('SELECT change_role(%s,%s,%s,%s)',(s,portal.text(d.get('employee')),d['enabled'],d['role']))
                    result={'notice':'管理权限已更新'}
                elif path=='/api/signup-review' and self.command=='POST':
                    d=self.read_json()
                    portal.valid(type(d.get('approve')) is bool)
                    reason=d.get('reason','')
                    portal.valid(isinstance(reason,str) and len(reason)<=300 and (not reason or reason.isprintable()))
                    fresh='sk-'+secrets.token_hex(32) if d['approve'] else None
                    c.execute('SELECT onboard(%s,%s,%s,%s,%s)',(s,portal.number(d.get('id')),d['approve'],reason.strip(),fresh))
                    result={'notice':'账号和默认 Key 已开通' if d['approve'] else '已拒绝注册申请'}
                elif path=='/api/change' and self.command=='POST':
                    result=portal.change(c,u,s,self.read_json(128000))
                elif path=='/api/own' and self.command=='POST':
                    data=self.read_json()
                    op=data.get('action')
                    portal.valid(op in ('switch','create','copy','delete'))
                    chosen=portal.number(data.get('id')) if op!='create' else None
                    group=portal.number(data.get('group')) if op in ('switch','create') else None
                    fresh='sk-'+secrets.token_hex(32) if op=='create' else None
                    result=portal.one(c,'SELECT own_action(%s,%s::inet,%s,%s,%s,%s) AS value',
                                     s,self.client_ip(),op,chosen,group,fresh)
                else:
                    raise ClientError(404,'功能不存在。')
            if path=='/api/models':
                result=dict(id=chosen,group=selection['group_id'],models=catalog.discover(selection['value'],self.client_ip()))
            self.json_reply(200,result)
        except ClientError as e:
            self.json_reply(e.status,{"error":e.message})
        except (BrokenPipeError,ConnectionResetError,TimeoutError):
            self.close_connection=True
        except psycopg.Error as e:
            errors={**DB_ERRORS,**staff.ERRORS,"KS401":(401,"请重新登录员工账号。"),
             "23505":(409,"项目名称或申请重复，请先检查现有记录。"),
             "55P03":(409,"正在处理其他变更，请稍后重试。")}
            status,msg=errors.get(e.sqlstate,(503,"暂时无法保存或读取数据，请刷新后重试。"))
            if status==503:
                print("Database error",e.sqlstate,getattr(e.diag,'statement_position',None),flush=True)
            self.json_reply(status,{"error":msg})
        except (TypeError,ValueError,KeyError,OverflowError,AttributeError) as e:
            print("Invalid operation",type(e).__name__,flush=True)
            self.json_reply(400,{"error":"请确认输入内容后重试。"})
        finally:
            pool.release()

if __name__=='__main__':
    if os.getuid() == 0:
        os.setgroups([])
        os.setgid(10001)
        os.setuid(10001)
    with accounting.db() as c:
        from config import IMAGE_GROUP
        if c.execute('SELECT image_group FROM team_core.instance').fetchone()['image_group'] != IMAGE_GROUP:
            raise RuntimeError('生图组配置与数据库不符，请先执行安装检查。')
    embedded.start()
    import gateway
    gateway.start()
    threading.Thread(target=accounting.loop,daemon=True).start()
    ThreadingHTTPServer((os.getenv('PRIVATE_BIND','0.0.0.0'),8000),Handler).serve_forever()
