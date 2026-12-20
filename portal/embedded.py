"""Private adapters for the two original applications. Not part of the public API."""
from collections import OrderedDict
from dataclasses import dataclass
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
from http.client import HTTPConnection,HTTPException
from urllib.parse import urlsplit
import os
import re
import secrets
import threading
import time
import json

import accounting
import catalog
import portal
import psycopg
from staff import ClientError
from portal import require, valid

from config import ORIGIN, IMAGE_GROUP, upstream
import access
DESTINATIONS={'chat':('chat-original',3000),'studio':('studio-original',8000)}
APP_SLOTS=threading.BoundedSemaphore(48)
MODEL_SLOTS=threading.BoundedSemaphore(16)
LIMIT=128*1024*1024

@dataclass(frozen=True)
class Job:
    session:bytes
    ip:str
    root:int
    tool:str
    kind:str
    key:int
    group:int
    model:str
    expires:float

# The private services get a single-job reference, never a session cookie or Sub2 key.
_lock=threading.Lock()
_jobs=OrderedDict()
def purge():
    now=time.monotonic()
    with _lock:
        while _jobs and next(iter(_jobs.values())).expires<=now:
            _jobs.popitem(last=False)

def issue(job):
    handle=secrets.token_urlsafe(36)
    purge()
    with _lock:
        require(len(_jobs)<10000,'当前排队任务较多，请稍后重试。',503)
        _jobs[handle]=job
    return handle

def get_job(header):
    kind,_,handle=header.partition(' ')
    with _lock:
        job=_jobs.get(handle) if kind=='Bearer' else None
    require(job and job.expires>time.monotonic(),'任务授权已过期，请重新提交。',401)
    return job

def complete(handle):
    if handle:
        with _lock:
            _jobs.pop(handle,None)

def copy_request(h,conn,target,headers):
    valid(not h.headers.get('Transfer-Encoding'))
    length=int(h.headers.get('Content-Length','0'))
    require(0<=length<=LIMIT,'上传内容过大。',413)
    valid(h.command=='POST' or not length)
    if h.command=='POST':
        headers['Content-Length']=str(length)
        headers['Content-Type']=h.headers.get('Content-Type','application/json')
    conn.putrequest(h.command,target,skip_accept_encoding=True)
    for k,v in headers.items():
        conn.putheader(k,v)
    conn.endheaders()
    if hasattr(h,'checked_body'):
        conn.send(h.checked_body)
        return
    while length:
        chunk=h.rfile.read(min(65536,length))
        if not chunk:
            raise ConnectionResetError()
        conn.send(chunk)
        length-=len(chunk)

def relay(h,conn,target,headers,frame=False):
    started=False
    try:
        h.connection.settimeout(120)
        copy_request(h,conn,target,headers)
        res=conn.getresponse()
        started=True
        h.send_response(res.status)
        for key in ('Content-Type','Content-Length','Content-Disposition','Content-Range','Retry-After','X-Request-Id','X-Robots-Tag','Content-Security-Policy','Permissions-Policy'):
            v=res.getheader(key)
            if v and '\r' not in v and '\n' not in v:
                h.send_header(key,v)
        h.send_header('Cache-Control','private, no-store')
        h.send_header('X-Content-Type-Options','nosniff')
        h.send_header('Referrer-Policy','no-referrer')
        h.send_header('X-Accel-Buffering','no')
        if frame:
            h.send_header('X-Frame-Options','SAMEORIGIN')
            h.send_header('Content-Security-Policy',"frame-ancestors 'self'")
        h.send_header('Connection','close')
        h.end_headers()
        if h.command!='HEAD':
            while True:
                chunk=res.read1(65536)
                if not chunk: break
                h.wfile.write(chunk)
                h.wfile.flush()
        return res.status
    except (OSError,HTTPException):
        if not started:
            raise ClientError(502,'工具暂时无法连接，请稍后重试。') from None
    finally:
        h.close_connection=True
        conn.close()

def purpose(tool,path,method,query):
    if tool=='chat':
        if method=='POST':
            return {'/api/chat':'dialog','/api/images':'image','/api/transcribe':'voice'}.get(path)
        if method in ('GET','HEAD') and path.startswith('/api/artifacts/'):
            return 'artifact'
    if tool=='studio':
        if method=='POST':
            return {'/api/generate':'image','/api/edit':'image','/api/optimize':'optimize'}.get(path)
        if path=='/api/catalog' and 'refresh=1' in query:
            return 'catalog'

def frame(h,parts,s):
    match=re.fullmatch(r'/embed/(chat|studio)(/.*)',parts.path)
    require(match,'页面不存在。',404)
    tool,path=match.groups()
    valid(h.command in ('GET','HEAD','POST') and not path.startswith('//') and '\\' not in path)
    kind=purpose(tool,path,h.command,parts.query)
    ip=h.client_ip()
    selected=h.headers.get('X-Team-Selected-Model','')
    valid(not selected or catalog.ID.fullmatch(selected))
    with accounting.db() as c:
        c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
        user=portal.check(c,s)
        root=user['root']
        require(root,'请先开通默认 Key。')
        if kind:
            image=kind in ('image','catalog')
            chosen=h.headers.get('X-Team-Image-ID' if image else 'X-Team-Text-ID','')
            valid(not chosen or re.fullmatch('[1-9][0-9]{0,18}',chosen))
            if chosen:
                chosen=portal.number(int(chosen))
            else:
                keys=portal.many(c,'SELECT * FROM personal_keys(%s)',s)
                chosen=next((k['id'] for k in keys if k['status']=='active' and (IMAGE_GROUP is not None and k['group_id']==IMAGE_GROUP)==image),None)
            require(chosen,'请先选择本人的生图 Key。' if image else '请先选择本人的对话 Key。',409)
            key=catalog.resolve(c,s,ip,chosen,image)
    headers={'X-Team-User':str(root),'X-Forwarded-Host':urlsplit(ORIGIN).netloc,'X-Forwarded-Proto':urlsplit(ORIGIN).scheme}
    for name in ('X-Chat-Owner','X-Requested-With','Sec-Fetch-Site','Origin','Accept','Range'):
        if h.headers.get(name):
            headers[name]=h.headers[name]
    handle=None
    if kind:
        if kind=='dialog':
            models=catalog.discover(key['value'],ip)
            if not selected and models and not h.headers.get('X-Team-Text-ID'):
                selected=models[0]
            require(selected and selected in models,'当前分组不支持所选模型，请刷新模型列表。',409)
        handle=issue(Job(s,ip,root,tool,kind,chosen,key['group_id'],selected,time.monotonic()+2*3600))
        headers['X-Team-Call']=handle
    if selected:
        headers['X-Team-Model']=selected
    conn=HTTPConnection(*DESTINATIONS[tool],timeout=950)
    status=None
    try:
        status=relay(h,conn,path+('?' + parts.query if parts.query else ''),headers,True)
    finally:
        if tool!='studio' or kind not in ('image','optimize') or status not in (None,202):
            complete(handle)


ROUTES={
    'dialog':('POST','/v1/responses'),
    'image':('POST','/v1/images/generations','/v1/images/edits'),
    'optimize':('POST','/v1/chat/completions'),
    'catalog':('GET','/v1/models'),
    'voice':('POST','/v1/audio/transcriptions')
}
class CallHandler(BaseHTTPRequestHandler):
    """Container-only, verified job reference and a fresh ownership check on each use."""
    def log_message(self,*args):
        pass
    def reject(self,status,detail='Request unavailable'):
        data=json.dumps({'error':{'message':detail,'code':status}}).encode()
        self.send_response(status)
        self.send_header('Content-Type','application/json')
        self.send_header('Content-Length',str(len(data)))
        self.end_headers()
        if self.command!='HEAD': self.wfile.write(data)
    def dispatch(self):
        if not MODEL_SLOTS.acquire(False):
            return self.reject(429)
        try:
            auth=self.headers.get('Authorization','')
            job=get_job(auth)
            if self.path=='/internal/done' and self.command=='POST' and job.tool=='studio':
                complete(auth.partition(' ')[2])
                self.send_response(204)
                self.end_headers()
                return
            if job.kind=='artifact':
                valid(self.command in ('GET','HEAD') and re.fullmatch(r'/v1/containers/[\w.-]+/files/[\w.-]+/content',self.path))
            else:
                method,*paths=ROUTES[job.kind]
                require(self.path in paths and self.command==method)
            with accounting.db() as c:
                c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
                user=portal.check(c,job.session)
                require(user['root']==job.root)
                chosen=catalog.resolve(c,job.session,job.ip,job.key,job.kind in ('image','catalog'))
                require(chosen['group_id']==job.group,'分组已变更，请重新提交。',409)
            headers={'Authorization':'Bearer '+chosen['value'],'User-Agent':'Team-Workspace/'+job.tool.title(),
                 'Accept':self.headers.get('Accept','*/*')}
            decision=access.verify(chosen['value'],job.ip)
            access.check_embedded(self,decision,job.kind,job.model)
            conn=upstream(900)
            relay(self,conn,self.path,headers)
        except ClientError as e:
            self.reject(e.status,e.message)
        except psycopg.Error as e:
            self.reject(403 if e.sqlstate in ('KR401','KR404','KS401','KS403','KR403') else 503)
        except (ValueError,TypeError,KeyError,HTTPException):
            self.reject(400)
        except OSError:
            self.close_connection=True
        finally:
            MODEL_SLOTS.release()
    do_GET=do_HEAD=do_POST=dispatch

def start():
    server=ThreadingHTTPServer((os.getenv('PRIVATE_BIND','0.0.0.0'),8001),CallHandler)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    def cleanup():
        while True:
            time.sleep(60)
            purge()
    threading.Thread(target=cleanup,daemon=True).start()
