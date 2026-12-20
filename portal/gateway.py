"""Strict HTTP/SSE forwarding for platform-issued credentials. No generic catch-all route."""
import ipaddress
import json
import os
import re
import threading
from http.client import HTTPException
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
from urllib.parse import urlsplit

import psycopg
from access import permitted, read_checked, verify
from config import upstream
from embedded import relay
from staff import ClientError

SLOTS=threading.BoundedSemaphore(32)
POSTS={'/v1/responses','/v1/responses/compact','/v1/chat/completions','/v1/completions',
       '/v1/embeddings','/v1/images/generations','/v1/messages'}
FORWARD=('Accept','OpenAI-Beta','Anthropic-Version','Anthropic-Beta','X-Request-Id',
         'X-Client-Request-Id','Session_id','Conversation_id','Originator','Version')


class API(BaseHTTPRequestHandler):
    server_version='TeamAPI'
    sys_version=''

    def log_message(self,*args):
        pass

    def respond(self,status,body):
        payload=json.dumps(body,ensure_ascii=False,separators=(',',':')).encode('utf8')
        self.send_response(status)
        self.send_header('Content-Type','application/json; charset=utf-8')
        self.send_header('Content-Length',str(len(payload)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.end_headers()
        self.wfile.write(payload)

    def reject(self,status,detail):
        code={401:'invalid_api_key',403:'model_not_found',429:'rate_limit_exceeded',
              502:'upstream_unavailable',503:'service_unavailable'}.get(status,'invalid_request')
        self.respond(status,{'error':{'message':detail,'type':'invalid_request_error','code':code}})

    def handle_call(self):
        self.connection.settimeout(75)
        path=urlsplit(self.path).path
        listing=self.command=='GET' and path=='/v1/models'
        if not listing and not (self.command=='POST' and path in POSTS):
            raise ClientError(404,'此接口未启用。请使用 HTTP Responses 或 Chat Completions。')
        values=self.headers.get_all('Authorization',[])
        auth=re.fullmatch(r'Bearer (sk-[0-9a-f]{64})',values[0],re.I) if len(values)==1 else None
        if not auth:
            raise ClientError(401,'请使用工作台签发的 Bearer Key。')
        ip=str(ipaddress.ip_address(self.headers.get('X-Selfserve-Client-IP',self.client_address[0])))
        credential=auth.group(1)
        row=verify(credential,ip)
        headers={'Authorization':'Bearer '+credential,'User-Agent':'Team-Workspace/API',
                 'X-Real-IP':ip,'X-Forwarded-For':ip,'Accept-Encoding':'identity'}
        for field in FORWARD:
            value=self.headers.get(field)
            if value and len(value)<1024 and '\n' not in value and '\r' not in value:
                headers[field]=value
        if listing:
            conn=upstream(15)
            try:
                conn.request('GET',path,headers=headers)
                resp=conn.getresponse()
                if resp.status!=200:
                    raise ClientError(502,'Sub2 未返回可用的模型目录。')
                obj=json.loads(resp.read(2**21))
                source=obj.get('data',obj.get('models')) if isinstance(obj,dict) else obj
                if not isinstance(source,list):
                    raise ClientError(502,'Sub2 返回的模型目录格式不兼容。')
                models=[]
                for item in source:
                    name=item.get('id') or item.get('slug') if isinstance(item,dict) else item
                    if permitted(row,name):
                        models.append({'id':name,'object':'model','owned_by':'workspace'})
                self.respond(200,{'object':'list','data':models})
            finally:
                conn.close()
            return
        read_checked(self,row)
        relay(self,upstream(950),path,headers)

    def dispatch(self):
        if not SLOTS.acquire(False):
            return self.reject(429,'请求过多，请稍后重试。')
        try:
            self.handle_call()
        except ClientError as e:
            self.reject(e.status,e.message)
        except psycopg.Error as e:
            print('Access service error',e.sqlstate,flush=True)
            self.reject(503,'权限服务暂不可用。')
        except (ValueError,TypeError,KeyError,RecursionError):
            self.reject(400,'请求格式无效，请核对模型和 JSON。')
        except (HTTPException,OSError):
            self.close_connection=True
        finally:
            SLOTS.release()

    do_GET=do_POST=dispatch


def start():
    server=ThreadingHTTPServer((os.getenv('PRIVATE_BIND','0.0.0.0'),8002),API)
    threading.Thread(target=server.serve_forever,daemon=True).start()
