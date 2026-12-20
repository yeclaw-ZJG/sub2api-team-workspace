#!/usr/bin/env python3
"""Linux / Docker Compose deployment tool. Config is parsed as data, never sourced."""
import argparse
import getpass
import os
import re
import secrets
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
os.chdir(ROOT)
os.umask(0o077)
LAB = '.sandbox'
MAIN = 'secrets'


def fail(message):
    sys.exit(message)


def read_config(file):
    result = {}
    for number,raw in enumerate(Path(file).read_text('utf-8-sig').splitlines(),1):
        line=raw.strip()
        if not line or line.startswith('#'):
            continue
        name,sep,v=line.partition('=')
        if not sep or not re.fullmatch('[A-Z][A-Z0-9_]*',name) or name in result:
            fail(f'{file} 第 {number} 行需使用不重复的 KEY=value。')
        result[name]=v.strip()
    return result


def put(folder,name,value):
    path=Path(folder)/name
    if path.is_symlink():
        fail('密码文件不能是符号链接。')
    if not path.exists():
        with path.open('x',encoding='utf8') as dst:
            dst.write(value+'\n')
    if not path.is_file() or not path.stat().st_size:
        fail(f'请检查文件 {path}。')
    path.chmod(0o600)


def init_secrets(folder):
    dest=Path(folder)
    if dest.is_symlink():
        fail('请使用本地独立的密码目录。')
    dest.mkdir(exist_ok=True,mode=0o700)
    dest.chmod(0o700)
    put(folder,'app_password',secrets.token_urlsafe(40))
    put(folder,'owner_password',secrets.token_urlsafe(24))


def configure(lab, action, port):
    template=read_config('.env.example')
    if lab:
        if action=='sandbox':
            init_secrets(LAB)
            put(LAB,'db_admin_password',secrets.token_urlsafe(36))
        cfg=dict(template,COMPANY_NAME='演示工作台',OWNER_NAME='演示管理员',
                 PUBLIC_ORIGIN='http://127.0.0.1:'+str(port),LISTEN_PORT=str(port),
                 SUB2_NETWORK='team-workspace-lab-sub2',PGHOST='sandbox-db',PGDATABASE='lab',
                 PG_INSTALL_USER='lab_owner',SUB2_API='http://sub2-mock:8080',PGSSLMODE='disable',
                 SUB2_USER_ID='71',DEFAULT_GROUP_ID='31',IMAGE_GROUP_ID='32',RESTRICTED_GROUP_IDS='33',
                 COST_SOURCE='actual_cost',UNIT_TO_CNY='2',OPTIMIZE_MODEL='demo-text')
    else:
        if not Path('.env').is_file():
            fail('先运行 python3 deploy.py init 并编辑 .env。')
        cfg=read_config('.env')
        if set(cfg)!=set(template):
            fail('配置项与 .env.example 不一致，请核对字段名。差异为 '+', '.join(sorted(set(template)^set(cfg))))
        if cfg['SUB2_NETWORK']=='team-workspace-lab-sub2':
            fail('正式配置不可指向演示网络。')
        if cfg['PUBLIC_ORIGIN'].endswith('.example.com') or not cfg['PUBLIC_ORIGIN'].startswith('https://'):
            fail('请将 PUBLIC_ORIGIN 改为本公司的 HTTPS 入口，不含路径与尾斜杠。')
    for name in set(template)-{'IMAGE_GROUP_ID','OPEN_GROUP_IDS','RESTRICTED_GROUP_IDS'}:
        if not cfg[name]:
            fail('请填写 '+name)
    for key in ('LISTEN_PORT','PGPORT'):
        if not cfg[key].isdigit() or not 1<=int(cfg[key])<=65535:
            fail(key+' 必须是有效端口。')
    if not re.fullmatch('[a-zA-Z0-9_.-]+',cfg['SUB2_NETWORK']):
        fail('请核对 SUB2_NETWORK。')
    if cfg['PGSSLMODE'] not in ('disable','prefer','require','verify-ca','verify-full'):
        fail('请核对 PGSSLMODE。')
    folder=LAB if lab else MAIN
    if action not in ('down','status','sandbox-down','sandbox-status','logs','sandbox-logs'):
        required=['app_password']
        if action in ('check','install','sandbox'):
            required.append('db_admin_password')
        if action in ('sandbox','smoke'):
            required.append('owner_password')
        for name in required:
            path=Path(folder)/name
            if path.is_symlink() or not path.is_file() or path.stat().st_mode & 0o077:
                fail('请核对文件和权限 0600 · '+str(path))
    return dict(cfg,SECRET_DIR=folder,WORKSPACE_MODE='sandbox' if lab else 'sub2',
                SUB2_EXTERNAL='false' if lab else 'true')


def wait_edge(port):
    opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
    for _ in range(45):
        try:
            with opener.open(f'http://127.0.0.1:{port}/workspace/healthz',timeout=3) as r:
                if r.status==200 and b'true' in r.read(128):
                    print('通过 · 工作台、数据库和费用同步正常。')
                    return
        except OSError:
            pass
        time.sleep(2)
    fail('本机健康检查未通过。请按指南查看 team-portal 和 edge 日志。')


def main():
    parser=argparse.ArgumentParser(description='企业工作台安装与联调')
    parser.add_argument('action',choices=['init','db-password','check','install','up','status','down',
                                         'sandbox','smoke','sandbox-status','sandbox-down','logs','sandbox-logs','verify-files'])
    parser.add_argument('--port',type=int,default=17861,help='仅用于演示项目')
    args=parser.parse_args()
    action=args.action
    if action=='verify-files':
        import hashlib
        count=0
        for line in Path('MANIFEST.sha256').read_text('utf8').splitlines():
            checksum,name=line.split('  ',1)
            path=Path(name)
            if path.is_symlink() or not path.is_file() or ROOT not in path.resolve().parents:
                fail('文件缺失或路径异常 · '+name)
            if hashlib.sha256(path.read_bytes()).hexdigest()!=checksum:
                fail('校验失败 · '+name)
            count+=1
        if not count:
            fail('校验清单为空。')
        print(f'压缩包内 {count} 个文件校验通过。')
        return
    if action=='init':
        if Path('.env').is_symlink():
            fail('请使用本地 .env 配置。')
        if not Path('.env').exists():
            shutil.copyfile('.env.example','.env')
        init_secrets(MAIN)
        print('已准备 .env、secrets/app_password 和 secrets/owner_password。已有内容保持不变。')
        print('编辑 .env，再执行 python3 deploy.py db-password。')
        return
    if action=='db-password':
        if not Path(MAIN).is_dir() or Path(MAIN).is_symlink():
            fail('先执行 init。')
        if (Path(MAIN)/'db_admin_password').exists():
            fail('安装凭据文件已存在。需要更新时请先由本机管理员移走该文件。')
        if not sys.stdin.isatty():
            fail('请在交互终端输入密码，或直接用安全工具写入 0600 的 secrets/db_admin_password。')
        value=getpass.getpass('本公司 Sub2 的 PostgreSQL 安装账号密码（不回显） ')
        if not value:
            fail('口令不能为空。')
        put(MAIN,'db_admin_password',value)
        print('已保存本机安装凭据。核验安装后可删除该文件。')
        return
    lab=action.startswith('sandbox') or action=='smoke'
    cfg=configure(lab,action,args.port)
    project='team-workspace-lab' if lab else 'team-workspace'
    env={k:v for k,v in os.environ.items() if not k.startswith('COMPOSE_')}
    env.update(cfg)
    args0=['docker','compose','--env-file','/dev/null','-p',project,'-f','compose.yaml']
    if lab:
        args0+=['-f','compose.sandbox.yaml']
    def run(*cmd):
        subprocess.run(args0+list(cmd),env=env,check=True)
    run('config','--quiet')
    if action in ('check','install','sandbox'):
        import socket
        active=subprocess.run(['docker','ps','-q','--filter','label=com.docker.compose.project='+project,
                               '--filter','label=com.docker.compose.service=edge'],
                              text=True,capture_output=True,check=True).stdout.strip()
        if not active:
            with socket.socket() as sock:
                try:
                    sock.bind(('127.0.0.1',int(cfg['LISTEN_PORT'])))
                except OSError:
                    fail('回环监听端口不可用。请更换 LISTEN_PORT 或演示 --port。')
        if not lab:
            network=subprocess.run(['docker','network','inspect',cfg['SUB2_NETWORK']],
                                   stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            if network.returncode:
                fail('找不到指定的 Docker 网络。请在 Sub2 所在主机核对 SUB2_NETWORK。')

    if action in ('logs','sandbox-logs'):
        run('logs','--tail','80','team-portal','chat-original','studio-original','edge')
        return
    if action in ('down','sandbox-down'):
        run('down')
        print('已停止工作台，保留数据卷及数据库对象。')
        return
    if action in ('status','sandbox-status'):
        run('ps')
        wait_edge(cfg['LISTEN_PORT'])
        return
    if action=='smoke':
        run('run','--rm','--no-deps','verify')
        return
    if action=='sandbox':
        run('up','-d','--wait','--wait-timeout','100','sandbox-db','sub2-mock')
    if action in ('check','install','sandbox'):
        run('build','team-portal')
        run('run','--rm','--no-deps','setup','check')
        if action=='check':
            return
        run('build','chat-original','studio-original')
        run('pull','--policy','missing','edge')
        run('run','--rm','--no-deps','setup','install')
    run('up','-d','--wait','--wait-timeout','150','team-portal','chat-original','studio-original','edge')
    wait_edge(cfg['LISTEN_PORT'])
    if lab:
        print('仅回环演示 · '+cfg['PUBLIC_ORIGIN']+'/workspace/ · 管理员为演示管理员，初始密码见 .sandbox/owner_password。')
    else:
        print('工作台预期外部地址 · '+cfg['PUBLIC_ORIGIN']+'/workspace/')
        print('请完成 HTTPS 和首次改密。管理员初始密码保存在 secrets/owner_password。')


if __name__=='__main__':
    try:
        main()
    except subprocess.CalledProcessError as exc:
        fail('Docker 阶段未完成，请按上方阶段提示排查。退出码 '+str(exc.returncode))
    except FileNotFoundError:
        fail('缺少文件或 Docker 命令，请核对解压目录和运行依赖。')
