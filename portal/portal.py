from datetime import date,datetime
from decimal import Decimal,InvalidOperation
from uuid import UUID
from collections import defaultdict
from pathlib import Path
import secrets
import re
import json
from staff import ClientError
from accounting import ZONE
from config import ORIGIN

def require(ok,why="无权执行此操作。",status=403):
    if not ok:
        raise ClientError(status,why)

def valid(ok):
    require(ok,'请核对填写内容。',400)

def amount(v,optional=False):
    if optional and v is None:
        return None
    valid(isinstance(v,(str,float,int)) and re.fullmatch(r'[0-9]{1,11}(?:[.][0-9]{1,2})?',str(v)))
    return Decimal(str(v))

def number(v):
    valid(type(v) is int and 0<v<2**63)
    return v

def ident(v):
    try:
        return UUID(str(v))
    except ValueError:
        raise ClientError(400,'项目编号无效。')

def text(v,n=60):
    valid(isinstance(v,str) and 0<len(v.strip())<=n and v.strip().isprintable())
    return v.strip()

def one(c,q,*args):
    return c.execute(q,args).fetchone()

def many(c,q,*args):
    return c.execute(q,args).fetchall()

def check(c,s):
    user=one(c,'SELECT w.*, is_leader(%s) AS leader FROM who(%s) w',s,s)
    require(user,'请重新登录。',401)
    user['hr']=not user['admin'] and one(c,'SELECT may_review(%s) AS allowed',s)['allowed']
    user['company']=user['leader'] or user['hr']
    return user

def ledger_for(u):
    return 'ledger' if u['admin'] else 'team_ledger'

def wallet_snapshot():
    """Read only the wallet collector's numeric balance and published hourly sample."""
    try:
        info=json.loads(Path('/wallet/latest.json').read_text('utf8'))
        updated=datetime.fromtimestamp(info['observed'],ZONE)
        balance=Decimal(str(info['balance']))
        hourly=Decimal(str(info.get('spent') or 0))
        if not balance.is_finite() or not hourly.is_finite():
            return None
        stale=not 0<=(datetime.now(ZONE)-updated).total_seconds()<=90
        return dict(balance=balance,updated=updated,stale=stale,
            hourly=hourly if hourly>0 and not stale else None,
            minutes=int(max(balance,Decimal(0))*60/hourly) if hourly>0 and not stale else None)
    except (OSError,ValueError,KeyError,TypeError,ArithmeticError):
        return None

def project(c,u,pid,admin=False,editing=False,report=False):
    p=one(c,'SELECT * FROM projects WHERE id=%s',ident(pid))
    require(p and (u['leader'] or (report and u['company']) or (not admin and u['root'] and p['pm']==u['root'])))
    if editing:
        require(not p['end_at'],'该项目已归档。',409)
    return p

def summary(c,u,s):
    config=one(c,"""SELECT b.revision,b.monthly,pr.refreshed,now() AS server_time,
      date_trunc('month',now())::date AS month,pr.refreshed IS NULL OR pr.refreshed<now()-interval '90 seconds' AS stale
      FROM settings b CROSS JOIN progress pr""")
    config.update(one(c,'SELECT start_date AS first_day,image_group,default_group,unit_rate,source_column FROM team_core.instance'))
    config['api_base']=ORIGIN+'/v1'
    adm,root=u['admin'],u['root']
    ledger=ledger_for(u)
    reviewers=many(c,'SELECT * FROM hr_options(%s)',s) if adm else []
    accounts=many(c,'SELECT * FROM inbox(%s)',s) if u['company'] else []
    leader=u['leader']
    private={} if adm else {r['root']:r['name'] for r in many(c,'SELECT s.root,s.name FROM staff s JOIN excluded_roots x ON x.root=s.root')}
    if not leader:
        config.pop('monthly')
    people=many(c,"""SELECT s.*,o.root IS NOT NULL AS special FROM staff s LEFT JOIN overrides o ON o.root=s.root ORDER BY s.name""")
    people=[e for e in people if e['root'] not in private]
    pmap={e['root']:e for e in people}
    past={r['root'] for r in many(c,'SELECT root FROM history_people WHERE departed')}
    myself=pmap.get(root)
    projects=many(c,"""SELECT p.*,s.name AS manager,
         ARRAY(SELECT a.group_id FROM project_grants a JOIN team_keys.available_groups g ON g.id=a.group_id
          WHERE a.project=p.id AND g.requires_grant ORDER BY g.id) AS grants
        FROM projects p LEFT JOIN staff s ON s.root=p.pm ORDER BY p.end_at IS NOT NULL,p.start_at,p.name""")
    managed={p['id'] for p in projects if u['leader'] or (root and p['pm']==root)}
    mine=myself['project'] if myself else None
    reviews={p['id'] for p in projects} if u['company'] else managed
    allowed={str(pid) for pid in reviews}
    if mine:
        allowed.add(str(mine))
    if root:
        allowed.add('u:'+str(root))
    balances={row['owner']:row for row in many(c,'SELECT * FROM balances' if adm else 'SELECT * FROM team_balances') if leader or row['owner'] in allowed}
    month=config['month']
    stats=many(c,f"""SELECT root,project,sum(cost) AS cost,sum(tokens) AS tokens,sum(requests) AS calls,sum(missing) AS missing
      FROM {ledger} WHERE day>=%s AND day<%s::date+interval '1 month' GROUP BY root,project""",month,month)
    daily=many(c,f"""SELECT day,sum(cost) AS cost,sum(tokens) AS tokens,sum(requests) AS calls
      FROM {ledger} WHERE day>=%s AND day<%s::date+interval '1 month' AND root=%s
      GROUP BY day ORDER BY day""",month,month,root) if root else []
    shared=[]
    if u['company']:
        shared=[row for row in stats if row['root'] not in pmap and row['root'] not in past]
        # Do not infer an employee from a shared Sub2 user_id.
        labels={r['root']:r['title'] for r in many(c,"SELECT * FROM shared_labels")}
        for row in shared:
            row['name']=labels.get(row['root'],'其他未归属用量')
    last_week={r['project']:r for r in many(c,f"""SELECT project,sum(cost) AS spend,sum(tokens) AS tokens
        FROM {ledger} WHERE project IS NOT NULL AND day>=current_date-7 AND day<current_date GROUP BY project""")}
    for p in projects:
        if p['pm'] in private:
            p['pm'],p['manager'],p['pm_private']=None,'已指定',True
        p['week_spend']=last_week.get(p['id'],{}).get('spend',0)
        p['week_tokens']=last_week.get(p['id'],{}).get('tokens',0)
        p['week_days']=min(7,max(0,(config['server_time'].date()-p['start_at'].date()).days))
        p['members']=[e['root'] for e in people if e['project']==p['id']]
        p['manager_access']=p['id'] in managed
        p['can_review']=p['id'] in reviews
        if not p['can_review']:
            p['week_spend']=p['week_tokens']=None
            p['budget']=None
            p['manager']=None
            if mine==p['id']:
                own=one(c,"SELECT coalesce(sum(cost),0) AS spend,coalesce(sum(missing),0) AS missing FROM team_ledger WHERE project=%s AND root=%s",mine,root)
                balances[str(mine)]=dict(owner=str(mine),cap=None,base=None,extra=0,personal_only=True,**own)
        if not p['manager_access']:
            p['count']=len(p.pop('members')) if p['can_review'] else None
            p.pop('members',None)
            p.pop('pm')
    staff=[]
    for e in people:
        if leader or e['root']==root:
            staff.append(e)
        elif (u['leader'] or managed) and (e['project'] in managed or (e['project'] is None and not e['deleted'])):
            staff.append({k:e[k] for k in ('name','root','project','deleted')})
    permitted=[p for p in projects if p['id'] in reviews or p['id']==mine]
    groups=many(c,'SELECT id,label,description,requires_grant FROM team_keys.available_groups ORDER BY position,label,id')
    detail=many(c,'SELECT * FROM personal_keys(%s)',s)
    actual=many(c,'SELECT id FROM allowed(%s)',root) if root else []
    additions=many(c,"""SELECT a.*,s.name,p.name AS title FROM requests a JOIN projects p ON a.project=p.id
       LEFT JOIN history_people s ON s.root=a.applicant WHERE (%s OR p.pm=%s) ORDER BY a.created_at DESC""",u['leader'],root)
    if not leader:
        groups=[g for g in groups if not g['requires_grant'] or g['id'] in {a['id'] for a in actual} or any(g['id'] in p['grants'] for p in permitted)]
    history=many(c,"""SELECT a.*,p.name FROM project_topups a JOIN projects p ON a.project=p.id
        WHERE %s OR p.pm=%s ORDER BY a.id DESC""",u['leader'],root)
    if private:
        additions=[row for row in additions if row['applicant'] not in private]
        for a in history+additions:
            for field in ('actor','reviewer'):
                if a.get(field) in private.values(): a[field]='管理人员'
    return dict(config=config,me=u,reviewers=reviewers,accounts=accounts,staff=staff,shared=shared,daily=daily,history=history,projects=permitted,balances=balances,groups=groups,keys=detail,
      allowed=[i['id'] for i in actual], pending=one(c,'SELECT pending_keys(%s) AS items',s)['items']['requests'] if leader else [],
      usage=[r for r in stats if ((r['root'] in pmap or r['root'] in past) and u['company']) or r['root']==root or (not u['company'] and r['project'] in reviews)],
      audit=many(c,"SELECT performed,actor,action,detail FROM audit ORDER BY id DESC LIMIT 100") if adm else [],topups=additions)

def tool_usage(c,u,s):
    period=one(c,"SELECT date_trunc('month',now())::date AS month,refreshed FROM progress")
    data={k:dict(cost=0,calls=0,missing=0) for k in ('chat','studio')}
    for row in many(c,"""SELECT source,sum(cost) AS cost,sum(requests) AS calls,sum(missing) AS missing
        FROM ledger WHERE root=%s AND source IN ('chat','studio') AND day>=%s AND day<=current_date GROUP BY source""",
        u['root'],period['month']):
        source=row.pop('source')
        data[source]=row
    return dict(owner=u['root'],keys=many(c,'SELECT * FROM personal_keys(%s)',s),**period,**data)

def statement(c,u,params):
    """Daily rows by historical owner. The user's scope is applied before aggregation."""
    period=one(c,"SELECT current_date AS today,refreshed,installed_at FROM progress CROSS JOIN settings")
    today=period['today']
    first_day=one(c,'SELECT start_date FROM team_core.instance')['start_date']
    def boundary(key,default):
        values=params.get(key)
        if values is None:
            return default
        valid(len(values)==1 and re.fullmatch(r'\d{4}-\d{2}-\d{2}',values[0]))
        try:
            return date.fromisoformat(values[0])
        except ValueError:
            raise ClientError(400,'日期无效，请重新选择。') from None
    start=boundary('start',max(today.replace(day=1),first_day))
    end=boundary('end',today)
    require(first_day<=start<=end<=today,'日期范围须在账本起始日和今天之间。',400)
    require((end-start).days<366,'每次最多查询 366 个自然日。',400)
    rows=many(c,f"""
        WITH daily AS (
          SELECT day,root,project,model,sum(cost)::text AS cost,sum(tokens) AS tokens,
            sum(requests) AS calls,sum(missing) AS missing
          FROM {ledger_for(u)} WHERE day BETWEEN %s AND %s AND (%s OR root=%s OR project IN (SELECT id FROM projects WHERE pm=%s))
          GROUP BY day,root,project,model
        )
        SELECT d.*,coalesce(s.name,l.title,'未归属用量') AS name,s.root IS NULL AS shared,coalesce(s.departed,false) AS departed,
               p.name AS project_name,coalesce(p.imported AND d.day<=%s,false) AS estimated
        FROM daily d LEFT JOIN history_people s ON s.root=d.root
          LEFT JOIN shared_labels l ON l.root=d.root LEFT JOIN projects p ON p.id=d.project
        ORDER BY d.day DESC,d.root,d.project,d.model""",
        start,end,u['company'],u['root'],u['root'],period['installed_at'].date())
    data=dict(start=start,end=end,updated=period['refreshed'],rows=rows)
    if u['admin']:
        data['wallet']=wallet_snapshot()
    return data

def retro(c,u,pid):
    p=project(c,u,pid,report=True)
    last=one(c,'select refreshed from progress')['refreshed']
    data=many(c,f"""SELECT l.day,coalesce(e.name,'员工 #'||l.root)||CASE WHEN e.departed THEN '（已离职）' ELSE '' END AS person,l.model,
       sum(l.tokens) AS tokens,sum(l.cost) AS cost,sum(l.requests) AS requests,sum(l.missing) AS missing
       FROM {ledger_for(u)} l LEFT JOIN history_people e ON l.root=e.root WHERE l.project=%s GROUP BY l.day,l.root,e.name,e.departed,l.model ORDER BY l.day""",p['id'])
    periods=many(c,"""SELECT coalesce(s.name,'员工 #'||m.root)||CASE WHEN s.departed THEN '（已离职）' ELSE '' END AS name,m.joined,m.left_at FROM membership m
        LEFT JOIN history_people s ON s.root=m.root WHERE m.project=%s AND
        (%s OR NOT EXISTS(SELECT FROM excluded_roots x WHERE x.root=m.root)) ORDER BY m.joined,s.name""",p['id'],u['admin'])
    return dict(name=p['name'],periods=periods,start=p['start_at'].date(),end=(p['end_at'] or datetime.now(ZONE)).date(),
        updated=last,estimated=p['imported'],rows=data,missing=sum(r['missing'] for r in data))

def member_ids(c,values):
    valid(isinstance(values,list) and len(values)<=2000)
    roots=sorted({number(r) for r in values})
    rows=many(c,'SELECT * FROM staff WHERE root=ANY(%s::bigint[])',roots)
    valid(len(rows)==len(roots))
    return roots

def change(c,u,s,d):
    kind=d.get("action")
    valid(isinstance(kind,str))
    c.execute('SELECT pg_advisory_xact_lock(802157015)')
    c.execute('SELECT pg_advisory_xact_lock(802157014)')
    u=check(c,s)
    private=set() if u['admin'] else {r['root'] for r in many(c,'SELECT root FROM excluded_roots')}
    cfg=one(c,"SELECT revision,date_trunc('month',now())::date AS current_month FROM settings FOR UPDATE")
    require(cfg['revision']==d.get('revision'),'数据已更新，请刷新后重试。',409)
    if kind not in ('members','apply_extra'):
        require(u['leader'])
    pid=d.get('project')
    who=u['name']
    moved=0
    if kind in ('project','archive','members','permissions','apply_extra'):
        p=project(c,u,pid,editing=True) if pid else None
        valid(p or kind=='project')
        if kind=='project':
            name=text(d.get('name'))
            pm=d.get('pm')
            require(pm not in private)
            if p and p['pm'] in private:
                pm=p['pm']
            elif pm is not None:
                require(one(c,"SELECT root FROM staff WHERE root=%s AND NOT deleted",number(pm)),'请指定已绑定员工。',400)
            valid('budget' in d)
            cap=amount(d.get('budget'),True)
            if not p:
                pid=one(c,"INSERT INTO projects(name,pm,budget) VALUES(%s,%s,%s) RETURNING id",name,pm,cap)['id']
            else:
                c.execute('UPDATE projects SET name=%s,pm=%s,budget=%s WHERE id=%s',(name,pm,cap,p['id']))
            action='修改项目' if p else '创建项目'
            manager=one(c,'SELECT name FROM staff WHERE root=%s',pm)
            note=f"{name} · PM {manager['name'] if manager else '待指定'} · 项目初始预算 {fmt(cap)}"
        elif kind=='apply_extra':
            val=amount(d.get('amount'))
            valid(val>0 and u['root'])
            require(p['budget'] is not None,'该项目没有设置总预算，无需追加。',409)
            reason=text(d.get('reason'),240)
            c.execute("INSERT INTO requests(project,applicant,amount,reason) VALUES(%s,%s,%s,%s)",(pid,u['root'],val,reason))
            action,note='申请追加',f"{p['name']} · {fmt(val)} · {reason}"
        else:
            original=set(r['root'] for r in many(c,'SELECT root FROM membership WHERE project=%s AND left_at IS NULL',pid))
            grants=set(r['group_id'] for r in many(c,'SELECT group_id FROM project_grants WHERE project=%s',pid))
            labels={r['id']:r['label'] for r in many(c,'SELECT * FROM team_keys.available_groups WHERE requires_grant')}
            selected,permissions=original,grants.intersection(labels)
            if kind=='members':
                selected=set(member_ids(c,d.get('members')))
                require(not (selected&private))
                selected|=original&private
            if kind=='archive':
                selected,permissions=set(),set()
            if kind=='permissions':
                valid(isinstance(d.get('groups'),list))
                permissions={number(i) for i in d['groups']}
                require(permissions<=set(labels),'分组已变化，请刷新。',409)
            out=original-selected
            into=selected-original
            if out and not u['leader']:
                b=one(c,'SELECT spend,cap FROM balances WHERE owner=%s',str(pid))
                require(b['cap'] is None or b['spend']<b['cap'],'项目预算已用尽，请联系管理员处理成员移出。')
            c.execute('SELECT lock_roots(%s::bigint[])',(sorted(original|selected),))
            new_members=many(c,'SELECT * FROM staff WHERE root=ANY(%s::bigint[])',list(into))
            require(all(r['project'] is None and not r['deleted'] for r in new_members),'成员已加入其他项目或账号已移除。',409)
            if permissions and selected:
                mismatched=one(c,"""SELECT r,g FROM unnest(%s::bigint[]) r CROSS JOIN unnest(%s::bigint[]) g
                    WHERE NOT eligible(r,g) LIMIT 1""",list(selected),list(permissions))
                require(not mismatched,'部分成员不符合该分组的 Sub2 访问条件。',409)
            if out:
                c.execute('UPDATE membership SET left_at=clock_timestamp() WHERE root=ANY(%s) AND left_at IS NULL AND project=%s',(list(out),pid))
            for r in into:
                c.execute('INSERT INTO membership(project,root,joined) VALUES(%s,%s,clock_timestamp())',(pid,r))
            if kind in ('archive','permissions'):
                c.execute('DELETE FROM project_grants WHERE project=%s',(pid,))
                for g in permissions:
                    c.execute('INSERT INTO project_grants VALUES(%s,%s)',(pid,g))
            for r in original:
                for g in grants if r in out else grants-permissions:
                    moved+=one(c,'SELECT detach_group(%s,%s) AS n',r,g)['n']
            if kind=='archive':
                c.execute('UPDATE projects SET end_at=clock_timestamp() WHERE id=%s',(pid,))
                c.execute("UPDATE requests SET state='closed',reviewer=%s,reviewed_at=now(),decision_note='项目归档' WHERE project=%s AND state='pending'",(who,pid))
            action={'permissions':'项目分组授权','members':'项目成员调整','archive':'归档项目'}[kind]
            names={r['root']:r['name'] for r in many(c,'SELECT root,name FROM staff')}
            desc=lambda ids:'、'.join(names.get(i,str(i)) for i in sorted(ids)) or '无'
            note=p['name']+' · '+('、'.join(labels[i] for i in sorted(permissions)) or '无额外授权' if kind=='permissions' else f'加入 {desc(into)} · 移出 {desc(out)}')
    elif kind=='personal':
        r=number(d.get('root'))
        require(r not in private)
        member=one(c,'SELECT * FROM staff WHERE root=%s',r)
        valid(member and isinstance(d.get('groups'),list))
        new={number(i) for i in d['groups']}
        old=set(member['personal'])
        labels={v['id']:v['label'] for v in many(c,'SELECT id,label FROM team_keys.available_groups WHERE requires_grant')}
        valid(new<=set(labels))
        require(sorted(d.get('before',[]))==sorted(old),'原授权已变化，请刷新。',409)
        for g in sorted(old^new):
            moved+=one(c,'SELECT manage_group(%s,%s,%s,%s) AS n',s,r,g,g in new)['n']
        action,note='个人授权',member['name']+' · '+('、'.join(labels[g] for g in new) or '无单独授权')
    elif kind=='default':
        val=amount(d.get('monthly'),True)
        c.execute('UPDATE settings SET monthly=%s',(val,))
        action,note='公司默认额度',fmt(val)
    elif kind=='quota':
        r=number(d.get('root'))
        require(r not in private)
        member_ids(c,[r])
        mode=d.get('mode')
        valid(mode in ('default','specific','unlimited'))
        val=amount(d.get('monthly')) if mode=='specific' else None
        if mode=='default':
            c.execute('DELETE FROM overrides WHERE root=%s',(r,))
        else:
            c.execute('INSERT INTO overrides VALUES(%s,%s) ON CONFLICT(root) DO UPDATE SET monthly=excluded.monthly',(r,val))
        action,note='个人月度额度',one(c,'SELECT name FROM staff WHERE root=%s',r)['name']+' · '+('跟随默认' if mode=='default' else fmt(val))

    elif kind in ('topup','review_extra'):
        if kind=='review_extra':
            item=one(c,"SELECT * FROM requests WHERE id=%s AND state='pending' FOR UPDATE",number(d.get('id')))
            require(item,'该申请已处理或已过期。',409)
            require(item['applicant'] not in private)
            owner=str(item['project'])
            valid(type(d.get('approve')) is bool)
            val=item['amount'] if d['approve'] else 0
            note_text=d.get('note','')
            valid(isinstance(note_text,str) and len(note_text)<=240 and (not note_text or note_text.isprintable()))
            c.execute("UPDATE requests SET state=%s,reviewer=%s,reviewed_at=now(),decision_note=%s WHERE id=%s",('approved' if val else 'rejected',who,note_text.strip(),item['id']))
        else:
            owner=d.get('owner')
            valid(isinstance(owner,str))
            val=amount(d.get('amount'))
            valid(val>0)
        if owner.startswith('u:'):
            valid(re.fullmatch(r'u:[1-9][0-9]{0,17}',owner))
            require(int(owner[2:]) not in private)
        b=one(c,'SELECT * FROM balances WHERE owner=%s',owner)
        require(b and (b['cap'] is not None or val==0),'该对象未设置费用上限，无需追加。',409)
        if owner.startswith('u:'):
            title=one(c,'SELECT name FROM staff WHERE root=%s',int(owner[2:]))['name']
        else:
            title=project(c,u,owner,editing=True)['name']
        if val and not owner.startswith('u:'):
            c.execute('INSERT INTO project_topups(project,amount,actor) VALUES(%s,%s,%s)',(owner,val,who))
        elif val:
            c.execute("""INSERT INTO topups VALUES(%s,%s,%s) ON CONFLICT(owner,month)
               DO UPDATE SET amount=topups.amount+excluded.amount""",(owner,cfg['current_month'],val))
        action,note=(('个人当月追加' if owner.startswith('u:') else '项目预算追加') if val else '驳回申请'),title+' · '+fmt(val)
    else:
        raise ClientError(400,'操作无效。')
    if moved:
        note+=f' · {moved} 把 Key 已回到基础分组'
    c.execute('INSERT INTO audit(actor,action,detail) VALUES(%s,%s,%s)',(who,action,note))
    c.execute('UPDATE settings SET revision=revision+1')
    c.execute('SELECT enforce()')
    return {'notice':action+'成功','moved':moved if u['admin'] or not private else 0}

def fmt(value):
    return '不限额' if value is None else '¥'+str(value)
