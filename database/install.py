"""Database bootstrap for the Docker Compose installer. Never logs personal data or credentials."""
import os
import re
import sys
import secrets
from decimal import Decimal
from pathlib import Path

import psycopg
from psycopg import sql
from config import IMAGE_GROUP, upstream
from staff import normalize_name, new_password_hash, ClientError

ROOT = Path(__file__).resolve().parent
OWNER = 'team_workspace_owner'
APP = 'team_workspace_app'
SCHEMAS = ['team_core', 'team_keys', 'team_requests', 'team_portal']
KEY_COLS = ('id user_id key name group_id status created_at updated_at deleted_at expires_at ip_whitelist '
            'ip_blacklist quota quota_used rate_limit_5h rate_limit_1d rate_limit_7d')
NEEDED = {
    'api_keys': KEY_COLS,
    'users': 'id role status deleted_at',
    'groups': 'id name status deleted_at subscription_type is_exclusive',
    'user_allowed_groups': 'user_id group_id',
    'user_subscriptions': 'user_id group_id status deleted_at expires_at',
    'usage_logs': ('id user_id api_key_id requested_model model upstream_model created_at input_tokens output_tokens '
                   'cache_read_tokens cache_creation_tokens user_agent'),
    'auth_cache_invalidation_outbox': 'id cache_key',
}
PHASE = "读取配置"


class SetupError(Exception):
    pass


def ensure(ok, msg):
    if not ok:
        raise SetupError(msg)


def positive(token):
    ensure(re.fullmatch(r'[1-9]\d{0,17}', token) is not None, '用户号、分组号必须为正整数。')
    return int(token)


def ids(name):
    raw = os.getenv(name, '').strip()
    return [positive(v.strip()) for v in raw.split(',')] if raw else []


def secret(name):
    path = Path('/run/bootstrap') / name
    ensure(path.is_file() and not path.is_symlink(), '缺少安装密码文件，请核对 secrets 目录。')
    value = path.read_text('utf8').rstrip('\r\n')
    ensure(value and '\n' not in value and '\r' not in value, '密码文件必须只有一行且非空。')
    return value


def scalar(c, query, *args):
    row = c.execute(query, args).fetchone()
    return row[0] if row else None


class Target:
    def __init__(self):
        self.uid = positive(os.environ['SUB2_USER_ID'])
        self.default = positive(os.environ['DEFAULT_GROUP_ID'])
        self.image = IMAGE_GROUP
        self.restricted = set(ids('RESTRICTED_GROUP_IDS'))
        self.opened = set(ids('OPEN_GROUP_IDS')) | {self.default}
        ensure(not self.restricted & self.opened, '普通分组和授权分组不能重复，默认分组必须开放。')
        if self.image:
            positive(str(self.image))
            ensure(self.default != self.image, '默认文字分组与生图分组必须不同。')
            if self.image not in self.restricted:
                self.opened.add(self.image)
        self.groups = [self.default] + sorted(self.opened - {self.default}) + sorted(self.restricted)
        ensure(len(self.groups) <= 100, '最多配置 100 个分组。')
        self.title, self.login = normalize_name(os.environ['OWNER_NAME'])
        self.source = os.environ['COST_SOURCE']
        ensure(self.source in ('actual_cost', 'total_cost'), 'COST_SOURCE 必须是 actual_cost 或 total_cost。')
        rate = os.environ['UNIT_TO_CNY']
        ensure(re.fullmatch(r'\d{1,8}(?:\.\d{1,10})?', rate) and Decimal(rate)>0,
               '请填写每个 Sub2 计费单位折合多少人民币，必须是正数。')
        self.rate = Decimal(rate)
        self.mode = os.environ['WORKSPACE_MODE']
        ensure(self.mode in ('sandbox','sub2'), '无效部署类型。')
        self.params = {'USER_ID':str(self.uid), 'GROUP_IDS':','.join(map(str,self.groups)),
                       'SOURCE':self.source, 'UNIT_RATE':str(self.rate)}


def check_http():
    global PHASE
    PHASE = '检查 Sub2 HTTP 入口'
    conn = upstream(8)
    try:
        conn.request('GET','/health',headers={'Accept':'application/json'})
        res = conn.getresponse()
        ensure(res.status==200, 'Sub2 的 /health 未返回 200，请检查 SUB2_API 根地址、端口和网络。')
        ensure('html' not in res.getheader('Content-Type','').lower(), '/health 返回了网页，请填写 Sub2 容器的 API 根地址。')
    finally:
        conn.close()
    print('通过 · Sub2 内网 /health')


def columns(c, t):
    global PHASE
    PHASE = '检查 Sub2 表结构'
    ensure(c.info.server_version >= 150000, '需要 PostgreSQL 15 或更高版本。')
    ensure(scalar(c,"SHOW server_encoding") == 'UTF8','数据库需要使用 UTF8。')
    found = {}
    for table, cols in NEEDED.items():
        found[table] = dict(c.execute("""SELECT column_name,character_maximum_length
            FROM information_schema.columns WHERE table_schema='public' AND table_name=%s""",(table,)))
        missing = sorted(set(cols.split()) - set(found[table]))
        ensure(not missing, '缺字段或安装账号无权访问 public.' + table + ' · ' + ', '.join(missing))
    ensure(t.source in found['usage_logs'],'usage_logs 中找不到所选费用字段。')
    width = found['api_keys']['key']
    ensure(width is None or width>=67, 'api_keys.key 宽度不足，请先升级 Sub2。')
    ensure(not scalar(c,"""SELECT EXISTS(SELECT FROM pg_namespace n CROSS JOIN LATERAL
         aclexplode(coalesce(n.nspacl,acldefault('n',n.nspowner))) a
         WHERE n.nspname='public' AND a.grantee=0 AND a.privilege_type='CREATE')"""),
           'public 允许所有人建对象，请由 DBA 核对并收紧 CREATE 权限后再安装。')
    ensure(scalar(c,"SELECT to_regprocedure('public.enqueue_auth_cache_invalidation(text)') IS NOT NULL"),
           '缺少 Sub2 鉴权缓存失效函数，请先通过 Sub2 的正式迁移补齐。')
    ensure(scalar(c,"""SELECT EXISTS(SELECT FROM pg_trigger tr JOIN pg_proc f ON f.oid=tr.tgfoid
                 WHERE tgrelid='public.api_keys'::regclass AND NOT tgisinternal
                 AND tgenabled IN ('O','A') AND (tgtype & 24)=24
                 AND f.proname='enqueue_api_key_auth_cache_invalidation')"""),
           '缺少已启用的 Sub2 Key 更新和删除缓存失效触发器。')
    row_security = scalar(c, """SELECT string_agg(relname,',') FROM pg_class x
          JOIN pg_namespace n ON n.oid=x.relnamespace WHERE n.nspname='public' AND relrowsecurity AND relname=ANY(%s)""",list(NEEDED))
    ensure(not row_security,'检测到行级安全策略，请 DBA 单独评估适配。涉及 '+str(row_security))
    t.params['RESTRICT_GROUPS'] = 'restrict_public_groups' if 'restrict_public_groups' in found['users'] else 'false'
    t.params['GROUP_RULES'] = 'model_allowlist::jsonb' if 'model_allowlist' in found['groups'] else "'{}'::jsonb"
    print('通过 · PostgreSQL、Sub2 表结构及缓存失效机制')


def inspect(c, t):
    global PHASE
    columns(c,t)
    PHASE = '检查专属用户与分组'
    restrict = t.params['RESTRICT_GROUPS']
    user = c.execute(f"""SELECT {restrict} FROM public.users WHERE id=%s AND deleted_at IS NULL
                        AND role='user' AND status='active'""",(t.uid,)).fetchone()
    ensure(user is not None, 'SUB2_USER_ID 必须指向启用的普通用户，不可使用管理员账号。')
    t.labels = {}
    for gid in t.groups:
        group = c.execute("""SELECT name,CASE subscription_type
             WHEN 'standard' THEN (NOT is_exclusive AND NOT %s) OR
              EXISTS(SELECT FROM public.user_allowed_groups WHERE user_id=%s AND group_id=%s)
             WHEN 'subscription' THEN EXISTS (SELECT FROM public.user_subscriptions WHERE user_id=%s
              AND group_id=%s AND deleted_at IS NULL AND status='active' AND expires_at>now())
             ELSE false END
             FROM public.groups WHERE id=%s AND status='active' AND deleted_at IS NULL""",
             (user[0],t.uid,gid,t.uid,gid,gid)).fetchone()
        ensure(group and group[1], f'分组 {gid} 不可用，请核对分组状态、用户授权及订阅有效期。')
        t.labels[gid] = group[0]
    print(f'通过 · 普通用户及 {len(t.groups)} 个分组，计费采用 {t.source} × {t.rate} 元')
    PHASE = '检查重复安装及命名冲突'
    schemas = scalar(c, 'SELECT count(*) FROM pg_namespace WHERE nspname=ANY(%s)',SCHEMAS)
    roles = scalar(c, 'SELECT count(*) FROM pg_roles WHERE rolname=ANY(%s)',[APP,OWNER])
    triggers = scalar(c, """SELECT count(*) FROM pg_trigger WHERE tgrelid='public.api_keys'::regclass
                           AND starts_with(tgname,'team_workspace_') AND tgenabled IN ('O','A')""")
    if schemas or roles or triggers:
        ensure((schemas,roles,triggers)==(4,2,4), '已有同名对象或安装不完整。请先核对目标集群，程序不会覆盖。')
        same = scalar(c, """SELECT schema_version=1 AND mode=%s AND owner_name=%s AND gateway_user=%s
                  AND default_group=%s AND image_group IS NOT DISTINCT FROM %s::bigint AND source_column=%s
                  AND unit_rate=%s FROM team_core.instance WHERE singleton""",
                  t.mode,t.login,t.uid,t.default,t.image,t.source,t.rate)
        groups = dict(c.execute('SELECT id,requires_grant FROM team_core.group_config'))
        ensure(same and groups=={g:g in t.restricted for g in t.groups},
               '当前库已绑定不同参数。请恢复原配置，勿用重复安装修改分组、用户或费率。')
        with psycopg.connect(user=APP,password=secret('app_password'),connect_timeout=5) as app:
            ensure(scalar(app,'SELECT count(*) FROM team_portal.progress')==1,'运行账号校验未通过。')
        print('已安装 · 数据库标识和运行凭据匹配，保留现有数据及密码。')
        return True
    ensure(scalar(c, """SELECT rolsuper OR (rolcreaterole AND has_database_privilege(current_database(),'CREATE')
          AND has_table_privilege('public.api_keys','TRIGGER')) FROM pg_roles WHERE rolname=current_user"""),
           '安装账号需要建角色、建 schema、触发器与授权权限。')
    ensure(Path('/run/bootstrap/owner_password').is_file(), '首次安装缺少管理员密码文件，请先执行 init。')
    ensure(not scalar(c,'SELECT EXISTS(SELECT FROM public.api_keys WHERE user_id=%s)',t.uid),
           '该用户已有 Key 或删除记录，请新建干净的 Sub2 专属用户。')
    ensure(not scalar(c,'SELECT EXISTS(SELECT FROM public.usage_logs WHERE user_id=%s)',t.uid),
           '该用户已有调用历史，请另建 Sub2 专属用户。')
    print('通过 · 新用户无历史 Key 和用量，无对象冲突。')
    return False


def run_script(c,t,name):
    global PHASE
    PHASE = name
    body = (ROOT/name).read_text('utf8')
    for marker, value in t.params.items():
        body = body.replace('@'+marker+'@',value)
    ensure(not re.search(r'@[A-Z_]+@',body), 'SQL 模板配置不完整。')
    c.execute(body, prepare=False)


def provision(c, t):
    global PHASE
    PHASE = '创建独立角色与授权'
    ensure(len(secret('owner_password'))>=16, '随机管理员初始密码缺失或过短。')
    ensure(len(secret('app_password'))>=32, '运行账号密码缺失或过短。')
    c.execute("CREATE ROLE team_workspace_owner NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION")
    password = secret('app_password')
    verifier = c.pgconn.encrypt_password(password.encode(), APP.encode(), b'scram-sha-256').decode()
    c.execute(sql.SQL('CREATE ROLE team_workspace_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD {}').format(sql.Literal(verifier)))
    if not scalar(c,"SELECT rolsuper FROM pg_roles WHERE rolname=current_user"):
        c.execute("GRANT team_workspace_owner TO CURRENT_USER")
    c.execute(sql.SQL("GRANT CONNECT ON DATABASE {} TO team_workspace_app").format(sql.Identifier(c.info.dbname)))
    c.execute("GRANT USAGE ON SCHEMA public TO team_workspace_owner")
    for table, cols in NEEDED.items():
        if table=='auth_cache_invalidation_outbox':
            continue
        names = cols.split()
        if table=='usage_logs':
            names.append(t.source)
        if table=='users' and t.params['RESTRICT_GROUPS']!='false':
            names.append('restrict_public_groups')
        if table=='groups' and 'model_allowlist' in t.params['GROUP_RULES']:
            names.append('model_allowlist')
        c.execute(f"GRANT SELECT ({','.join(names)}) ON public.{table} TO team_workspace_owner")
    c.execute("""GRANT INSERT (user_id,key,name,group_id,expires_at,ip_whitelist,ip_blacklist),
              UPDATE (key,updated_at,deleted_at,group_id,status) ON public.api_keys TO team_workspace_owner""")
    c.execute("GRANT INSERT(cache_key) ON public.auth_cache_invalidation_outbox TO team_workspace_owner")
    c.execute("GRANT EXECUTE ON FUNCTION public.enqueue_auth_cache_invalidation(text) TO team_workspace_owner")
    for table in ('api_keys','auth_cache_invalidation_outbox'):
        seq = scalar(c,"SELECT pg_get_serial_sequence(%s,'id')",'public.'+table)
        if seq:
            c.execute(sql.SQL("GRANT USAGE ON SEQUENCE {} TO team_workspace_owner").format(sql.SQL(seq)))
    for namespace in SCHEMAS:
        c.execute(f'CREATE SCHEMA {namespace} AUTHORIZATION team_workspace_owner')
    c.execute("SET LOCAL ROLE team_workspace_owner")
    for name in ('adapter.sql','core.sql','portal.sql','billing.sql','gate.sql'):
        run_script(c,t,name)
    c.execute("SET LOCAL check_function_bodies = true")
    PHASE = '首次初始化'
    c.execute("""INSERT INTO team_core.instance(mode,owner_name,gateway_user,default_group,image_group,source_column,unit_rate)
                 VALUES(%s,%s,%s,%s,%s,%s,%s)""",(t.mode,t.login,t.uid,t.default,t.image,t.source,t.rate))
    for pos, gid in enumerate(t.groups):
        desc = '默认文字分组' if gid==t.default else '生图分组' if gid==t.image else '授权分组' if gid in t.restricted else '普通分组'
        c.execute("INSERT INTO team_core.group_config VALUES(%s,%s,%s,%s,%s)",
                  (gid,t.labels[gid],desc,pos,gid in t.restricted))
    c.execute("INSERT INTO team_portal.settings(seeded) VALUES(true)")
    c.execute("INSERT INTO team_portal.progress DEFAULT VALUES")
    c.execute("""INSERT INTO team_portal.model_acl(revision,policy)
              VALUES(1,'{"unknown":"open","defaults":{},"scopes":{}}'::jsonb)""")
    raw = 'sk-'+secrets.token_hex(32)
    root = scalar(c,"""INSERT INTO team_core.api_keys(user_id,key,name,group_id)
                       VALUES(%s,%s,%s,%s) RETURNING id""", t.uid,raw,t.title,t.default)
    c.execute("SELECT public.enqueue_auth_cache_invalidation(%s)",(raw,))
    c.execute("UPDATE team_core.instance SET owner_key=%s WHERE singleton",(root,))
    c.execute("INSERT INTO team_keys.default_keys(api_key_id,employee_name) VALUES(%s,%s)",(root,t.login))
    c.execute("""INSERT INTO team_requests.employees(name,display_name,password_hash,is_admin,api_key_id)
                 VALUES(%s,%s,%s,true,%s)""",(t.login,t.title,new_password_hash(secret('owner_password')),root))
    ensure(scalar(c,"SELECT team_keys.group_eligible(%s,%s)",root,t.default),'首次分组校验失败。')
    c.execute("RESET ROLE")
    run_script(c,t,'triggers.sql')
    c.execute("SET LOCAL ROLE team_workspace_owner")
    run_script(c,t,'permissions.sql')
    c.execute("RESET ROLE")
    ensure(not scalar(c, """SELECT has_any_column_privilege('team_workspace_app','public.api_keys','SELECT')
                OR has_any_column_privilege('team_workspace_app','public.usage_logs','SELECT')
                OR has_any_column_privilege('team_workspace_app','public.users','SELECT')"""),
            '数据库给 PUBLIC 开放了业务表读取权限，请核对数据库授权。')
    print('通过 · 已初始化专属管理员和默认 Key，未导入历史数据。')


def main():
    global PHASE
    action = sys.argv[1]
    ensure(action in ('check','install'), '未知操作。')
    t = Target()
    check_http()
    PHASE = '连接 Sub2 PostgreSQL'
    with psycopg.connect(user=os.environ['PG_INSTALL_USER'], password=secret('db_admin_password'),connect_timeout=8,
            options='-c search_path=pg_catalog,public,pg_temp -c timezone=Asia/Shanghai -c lock_timeout=3000 -c statement_timeout=45000') as c:
        if action=='check':
            c.execute('SET TRANSACTION READ ONLY')
        else:
            ensure(scalar(c,"SELECT pg_try_advisory_xact_lock(hashtextextended('team_workspace_install',0))"),
                   '已有另一安装任务，请稍后重试。')
        if not inspect(c,t) and action=='install':
            provision(c,t)
    print('安装事务已提交。' if action=='install' else '只读预检完成。')


if __name__=='__main__':
    try:
        main()
    except (SetupError,ClientError) as exc:
        sys.exit(str(exc))
    except Exception as exc:
        diag = getattr(exc,'diag',None)
        print('失败阶段 ·',PHASE,'错误类型',type(exc).__name__,'SQLSTATE',getattr(exc,'sqlstate',None) or '-')
        if diag:
            print('对象',diag.table_name or '-',diag.column_name or '-','SQL 位置',diag.statement_position or '-')
        sys.exit('操作中止。请查阅联部署指南中的排查表。')
