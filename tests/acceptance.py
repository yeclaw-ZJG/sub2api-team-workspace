"""Runs only in the disposable sandbox. Exercises the browser-facing and employee APIs."""
import http.client
import json
import os
import secrets
import string
import time
from decimal import Decimal
from pathlib import Path

import psycopg

assert os.environ['WORKSPACE_MODE']=='sandbox' and os.environ['PGHOST']=='sandbox-db'
assert os.environ['PGDATABASE']=='lab' and os.environ['PGUSER']=='lab_owner'
ORIGIN=os.environ['PUBLIC_ORIGIN']
ROOT=Path('/run/lab')
assert ORIGIN.startswith('http://127.0.0.1:')
db=psycopg.connect(password=(ROOT/'db_admin_password').read_text().strip(),autocommit=True,connect_timeout=5)
assert db.execute("SELECT mode,gateway_user,unit_rate FROM team_core.instance").fetchone()==('sandbox',71,2)
assert db.execute("SELECT to_regclass('public.usage_logs') IS NOT NULL").fetchone()[0]
tag=''.join(secrets.choice(string.ascii_lowercase) for _ in range(8))
person='演示员工'+tag
password=secrets.token_urlsafe(24)
project='演示项目'+tag
case=0


def passed(label):
    global case
    case+=1
    print(f'{case:02d} 通过 · {label}',flush=True)


class Client:
    def __init__(self):
        self.cookie=''

    def send(self,path,body=None,expect=200,headers=None,method=None,binary=False):
        headers={'Origin':ORIGIN,'Content-Type':'application/json','Cookie':self.cookie,**(headers or {})}
        data=body if isinstance(body,bytes) else json.dumps(body).encode() if body is not None else None
        con=http.client.HTTPConnection('edge',8080,timeout=20)
        try:
            con.request(method or ('POST' if data is not None else 'GET'),path,body=data,headers=headers)
            res=con.getresponse()
            raw=res.read()
            if res.status!=expect:
                raise AssertionError(f'{path} 预期 HTTP {expect}，实际 {res.status}')
            if res.getheader('Set-Cookie'):
                self.cookie=res.getheader('Set-Cookie').split(';')[0]
            return raw if binary else json.loads(raw)
        finally:
            con.close()

    def api(self,endpoint,*args,**kwargs):
        return self.send('/workspace/api/'+endpoint,*args,**kwargs)

    def overview(self):
        return self.api('overview')

    def change(self,action,**fields):
        return self.api('change',dict(action=action,revision=self.overview()['config']['revision'],**fields))

    def own(self,action,**fields):
        return self.api('own',dict(action=action,**fields))

    def grant(self,target,selection):
        view=self.api('model-access')
        return self.api('model-access/save',dict(revision=view['revision'],stamp=view['stamp'],
                                                 target=target,grants=selection))

    def default(self,model,opened):
        view=self.api('model-access/defaults')
        view['defaults'][model]=opened
        return self.api('model-access/defaults',{k:view[k] for k in ('stamp','revision','defaults')})


admin,emp=Client(),Client()
admin.api('overview',expect=401)
admin.api('session',{},403,headers={'Origin':'https://wrong.example.invalid'})
admin.api('session',dict(name=os.environ['OWNER_NAME'],password=(ROOT/'owner_password').read_text().strip()))
state=admin.overview()
assert state['me']['admin'] and state['config']['api_base']==ORIGIN+'/v1'
assert state['config']['image_group']==32 and state['keys'][0]['group_id']==31
assert state['config']['source_column']=='actual_cost'
assert state['config']['unit_rate']==2
passed('登录、来源校验、动态域名和分组配置')
emp.api('register',dict(name=person,password=password),202)
signup=next(a for a in admin.overview()['accounts'] if a['title']==person and a['state']=='pending')
admin.api('signup-review',dict(id=signup['id'],approve=True))
emp.api('session',dict(name=person,password=password))
profile=emp.overview()
root=profile['me']['root']
assert profile['keys'][0]['id']==root and profile['keys'][0]['group_id']==31
assert 33 not in profile['allowed'] and 34 not in profile['allowed']
emp.api('model-access',expect=403)
emp.api('members',expect=403)
emp.api('own',{'action':'create','group':33},403)
passed('员工注册、审批、自动发 Key 与员工访问范围')
admin.api('role',dict(employee=person,role='hr',enabled=True))
emp.api('members')
emp.api('model-access',expect=403)
admin.api('role',dict(employee=person,role='hr',enabled=False))
admin.api('role',dict(employee=person,role='leader',enabled=True))
assert not any(p['name']==os.environ['OWNER_NAME'] for p in emp.api('model-access')['people'])
admin.api('role',dict(employee=person,role='leader',enabled=False))
passed('人事、普通管理员和最高管理员权限边界')
admin.change('personal',root=root,groups=[33],before=[])
emp.own('create',group=33)
child=next(k['id'] for k in emp.overview()['keys'] if k['id']!=root)
admin.change('personal',root=root,groups=[],before=[33])
assert next(k for k in emp.overview()['keys'] if k['id']==child)['group_id']==31
emp.own('switch',id=child,group=32)
image_key=emp.own('copy',id=child)['value']
primary=emp.api('key',{})['key']
assert image_key!=primary
assert db.execute("SELECT count(*)>0 FROM public.auth_cache_invalidation_outbox").fetchone()[0]
passed('个人分组授权、收回后回退、子 Key 与缓存失效')
astra='gpt-6.3-astra'
auth={'Authorization':'Bearer '+primary}
def call(model,expect=200,credential=primary):
    return emp.send('/v1/responses',dict(model=model,input='example'),expect,
                    headers={'Authorization':'Bearer '+credential})
def catalog():
    return [v['id'] for v in emp.send('/v1/models',headers=auth)['data']]
admin.default(astra,True)
assert astra in catalog() and call(astra)['model']==astra
stream=emp.send('/v1/responses',dict(model=astra,input='example',stream=True),headers=auth,binary=True)
assert b'response.completed' in stream and b'Demo' in stream
emp.send('/v1/unknown',{},404,headers=auth)
emp.send('/v1/responses',b'{"model":"a","model":"b"}',400,headers=auth)
emp.send('/v1/responses',{},400,headers=auth)
passed('模型列表、HTTP、SSE 流式转发和请求格式检查')
admin.default(astra,False)
denied=call(astra,403)['error']
assert denied['code']=='model_not_found'
assert denied['message']=='当前无此模型权限，请向部门leader或者项目经理申请权限。'
assert astra not in catalog() and astra not in emp.api('models',{'id':root})['models']
call(astra+'-high',403)
call(astra,403,credential=image_key)
call('demo-text')
passed('关闭公司默认值，主子 Key、模型目录和拒绝提示同步')
admin.grant('person:'+str(root),[astra])
call(astra)
admin.grant('person:'+str(root),[])
call(astra,403)
passed('个人 Astra 授权及撤销')
admin.change('project',name=project,pm=root,budget='10')
pid=next(p['id'] for p in admin.overview()['projects'] if p['name']==project)
admin.change('members',project=pid,members=[root])
admin.change('permissions',project=pid,groups=[33])
assert 33 in emp.overview()['allowed']
admin.grant('project:'+pid,[astra])
call(astra)
emp.api('model-access',expect=403)
passed('项目分组、项目 Astra 继承及项目经理角色')
for item in ('chat','studio'):
    html=emp.send('/workspace/embed/'+item+'/',binary=True)
    assert b'<!doctype html' in html.lower()
    emp.send('/workspace/embed/'+item+'/api/health')
chat=emp.send('/workspace/embed/chat/api/chat',{'messages':[{'role':'user','content':'demo'}]},
              headers={'X-Team-Text-ID':str(root),'X-Team-Selected-Model':'demo-text'},binary=True)
assert b'Demo' in chat
studio='/workspace/embed/studio/api/'
data=emp.send(studio+'catalog?refresh=1',headers={'X-Team-Image-ID':str(child)})
assert any(m['id']=='gpt-image-2' and m['status']!='unavailable' for m in data['models'])
jid=emp.send(studio+'generate',{'model':'gpt-image-2','prompt':'demo'},202,
             headers={'X-Team-Image-ID':str(child),'X-Requested-With':'ImageStudio'})['id']
for _ in range(24):
    item=emp.send(studio+'jobs/'+jid)
    if item['status'] in ('succeeded','failed'):
        break
    time.sleep(.4)
assert item['status']=='succeeded',item.get('error',{}).get('code')
assert admin.send(studio+'jobs/'+jid,expect=404)
passed('内嵌对话流、生图任务、图像历史按员工隔离')


def usage(key,user,amount,agent='Team-Workspace/API'):
    db.execute("""INSERT INTO public.usage_logs(user_id,api_key_id,requested_model,actual_cost,total_cost,
                input_tokens,output_tokens,user_agent) VALUES(%s,%s,%s,%s,999,20,10,%s)""",
               (user,key,astra,amount,agent))


def until(condition):
    for _ in range(35):
        if condition():
            return
        time.sleep(.5)
    raise AssertionError('计费同步超时')


other=db.execute("""INSERT INTO public.api_keys(user_id,key,name,group_id) VALUES(72,%s,'隔离演示',34)
                    RETURNING id""",('sk-'+secrets.token_hex(32),)).fetchone()[0]
usage(other,72,'10000')
usage(root,71,'1.25')
usage(child,71,'2.50','Team-Workspace/Studio')
until(lambda: bool(emp.api('statement')['rows']))
rows=emp.api('statement')['rows']
assert len(rows)==1 and Decimal(rows[0]['cost'])==Decimal('7.50') and rows[0]['calls']==2
assert rows[0]['tokens']==60 and rows[0]['project']==pid and rows[0]['root']==root
assert not any(r['root']==other for r in admin.api('statement')['rows'])
assert emp.api('tool-usage')['studio']['cost']==5
assert db.execute('SELECT count(*) FROM team_core.usage_logs WHERE api_key_id=%s',(other,)).fetchone()[0]==0
assert not db.execute("SELECT has_any_column_privilege('team_workspace_app','public.api_keys','SELECT')").fetchone()[0]
passed('主子 Key 合并、实际扣费换算、工具来源与其他租户账单隔离')
usage(root,71,'2')
until(lambda: emp.overview()['keys'][0]['status']=='budget_paused')
assert all(k['status']!='active' for k in emp.overview()['keys'])
call(astra,401)
admin.change('topup',owner=pid,amount='5')
assert all(k['status']=='active' for k in emp.overview()['keys'])
call(astra)
passed('项目预算耗尽时主子 Key 同步暂停，追加后恢复')
admin.change('members',project=pid,members=[])
call(astra,403)
assert 33 not in emp.overview()['allowed']
admin.default(astra,True)
usage(root,71,'0.5')
until(lambda: len(emp.api('statement')['rows'])==2)
rows=emp.api('statement')['rows']
assert sum(Decimal(r['cost']) for r in rows if r['project']==pid)==Decimal('11.50')
assert sum(Decimal(r['cost']) for r in rows if r['project'] is None)==Decimal('1.00')
admin.change('quota',root=root,mode='specific',monthly='1')
assert emp.overview()['keys'][0]['status']=='budget_paused'
admin.change('quota',root=root,mode='default')
assert emp.overview()['keys'][0]['status']=='active'
passed('退组回收、历史归属保持、个人月额度暂停及恢复')
emp.own('delete',id=child)
assert len(emp.overview()['keys'])==1
admin.change('archive',project=pid)
item=next(p for p in admin.api('members')['employees'] if p['employee']==person)
admin.api('members/remove',dict(employee=person,version=item['version'],confirm=person))
emp.api('overview',expect=401)
call(astra,401)
assert all(r['departed'] for r in admin.api('statement')['rows'] if r['root']==root)
passed('删除子 Key、项目归档、离职停用及历史账单保留')
admin.api('session',method='DELETE')
admin.api('overview',expect=401)
passed('退出后会话失效')
print('全部完成。仅演示库写入了模拟数据。',flush=True)
