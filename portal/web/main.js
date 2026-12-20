'use strict';
const $=(q,el=document)=>el.querySelector(q), all=(q,el=document)=>[...el.querySelectorAll(q)];
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const yuan=n=>n==null?'不限额':'¥'+Number(n).toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const num=n=>Number(n||0).toLocaleString('zh-CN');
const tokens=n=>n>=1e9?(n/1e9).toFixed(2)+' B':n>=1e6?(n/1e6).toFixed(2)+' M':n>=1e3?(n/1e3).toFixed(1)+' K':num(n);
const when=(s,time=true)=>s?String(s).replace('T',' ').slice(0,time?16:10):'—';
const total=(rows,k)=>rows.reduce((v,r)=>v+Number(r[k]||0),0);
const paths={
 home:'M3 10 12 3l9 7v10H3z M9 20v-7h6v7',keys:'M14 15a6.5 6.5 0 1 0-5-5L2 17v5h5v-3h3v-2z M16 8h.1',
 chat:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6 4V6a2 2 0 0 1 2-2 M7 9h10 M7 13h6',
 studio:'M4 4h16v16H4z M4 17l5-6 4 4 3-3 4 5 M15 8h.1',
 projects:'M3 6a1 1 0 0 1 1-1h6l2 3h9v12H3z M3 11h18',retro:'M4 4v16h16 M8 16v-5 M13 16V6 M18 16V9',
 limit:'M20 8H5a2 2 0 0 1 0-4h13v4 M3 6v12a2 2 0 0 0 2 2h15V8 M20 12h-5v4h5',
 roles:'M2 20a7 6 0 0 1 14 0 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M17 4a4 4 0 0 1 0 7 M17 14a6 6 0 0 1 5 6',access:'M12 3 4 6v6c0 5 5 8 8 9 3-1 8-4 8-9V6z M8.5 12l2 2 5-5',approvals:'M8 5H5v16h14V5h-3 M9 3h6v4H9z M8.5 14l2 2 5-5',
 audit:'M4 12a8 8 0 1 0 2-5 L3 10 M3 5v5h5 M12 8v5l3 2',account:'M4 21a8 7 0 0 1 16 0 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
 refresh:'M20 10a8 8 0 0 0-14-4L3 9 M3 4v5h5 M4 14a8 8 0 0 0 14 4l3-3 M21 20v-5h-5',
 menu:'M3 6h18 M3 12h18 M3 18h18',out:'M12 5H4v14h8 M9 12h12 M17 8l4 4-4 4',
 add:'M5 12h14 M12 5v14',arrow:'M4 12h16 M14 6l6 6-6 6',close:'M6 6l12 12 M6 18 18 6',
 copy:'M8 8h12v13H8z M4 16H3V3h12v1', external:'M13 4h7v7 M20 4 9 15 M9 5H4v15h15v-5',
 reports:'M4 19h16 M5 15l5-5 4 3 6-8 M15 5h5v5',send:'M4 12h16 M13 5l7 7-7 7'
};
const icon=k=>`<svg class="icon" aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[k]||paths.arrow}"/></svg>`;
const brand=`<div class="brand"><img src="mark.svg" alt="" width="38" height="38"><div>${esc(window.workspaceName)}<small>AI WORKSPACE</small></div></div>`;
const base='/workspace/',url=page=>base+(page&&page!=='home'?page+'/':'');
const head=(title,hint='',action='')=>`<div class="sectionHead"><div><h2>${esc(title)}</h2>${hint?`<p>${esc(hint)}</p>`:''}</div>${action}</div>`;
const button=(label,act,id='',cls='',symbol='')=>`<button type="button" class="btn ${cls}" data-act="${act}" data-id="${esc(id)}">${symbol?icon(symbol):''}${esc(label)}</button>`;
const link=(title,page,cls='btn')=>`<a class="${cls}" href="${url(page)}" data-nav>${esc(title)}${icon('arrow')}</a>`;
const tag=(t,c='')=>`<span class="tag ${c}">${esc(t)}</span>`;
const empty=t=>`<div class="empty">${esc(t)}</div>`;
const box=(html,cls='')=>`<section class="panel ${cls}">${html}</section>`;
const ext=(path,label)=>`<a href="${path}" target="_blank" rel="noopener noreferrer" class="ext">${label}${icon('external')}</a>`;
let D,session,page,generation=0,busy=false,toastId,refreshId;
const me=()=>D.staff.find(x=>x.root===D.me.root),project=id=>D.projects.find(p=>p.id===id);
const groups=ids=>ids.map(id=>D.groups.find(g=>g.id===id)).filter(Boolean);
const balance=e=>D.balances[e?.project||'u:'+e?.root];
const role=()=>D.me.admin?'最高管理员':[D.me.leader?'管理员':'',D.me.hr?'人事':'',!D.me.leader&&D.projects.some(p=>p.manager_access)?'项目经理':''].filter(Boolean).join(' · ')||'员工';
const $app=$('#app'),modal=$('#modal');
function tell(msg,err=false){
 const n=$('#notice');n.hidden=false;n.textContent=msg;n.className=err?'error':'';
 clearTimeout(toastId);toastId=setTimeout(()=>n.hidden=true,3600);
}
async function api(name,body,method,signal){
 const r=await fetch(base+'api/'+name,{method:method||(body===undefined?'GET':'POST'),headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal,cache:'no-store'});
 const d=await r.json().catch(()=>({error:'服务未返回数据，请稍后重试。'}));
 if(!r.ok){const e=Error(d.error||'操作没有完成');e.code=r.status;throw e}
 return d;
}
function fail(e){
 if(e.name==='AbortError')return;
 if(e.code===401&&D){logoutLocal();return}
 const t=e.message==='Failed to fetch'?'网络暂时无法连接，请检查后重试。':e.message;
 const n=modal.open?$('.feedback',modal):$('#loginError');
 if(n)n.textContent=t;else tell(t,true);
}
function logoutLocal(){
 clearTimeout(refreshId);generation++;history.replaceState(null,'',location.href);window.portalTools?.reset();D=null;session=null;modal.close();loginPage();
}

function loginPage(create=false){
 document.title=window.workspaceName;
 $app.innerHTML=`<main class="auth"><div class="authWrap"><div class="intro">${brand}<div class="slogan"><div class="eyebrow">TEAM WORKSPACE</div><h1>企业 AI 工作台</h1><p>对话、生图、管理 Key，随时查看项目用量。</p></div><div class="art"></div></div>
 <div class="signin"><form id="login"><div class="mobbrand">${brand}</div><h2>${create?'创建员工账号':'欢迎回来'}</h2><p>${create?'管理员或人事审批通过后，可直接登录并使用默认 Key。':'使用员工姓名和工作台密码登录。'}</p>
 <div class="tabs"><button type="button" data-act="login" aria-selected="${!create}">登录</button><button type="button" data-act="register" aria-selected="${create}">创建账号</button></div>
 <label>员工姓名<input name="name" autocomplete="username" placeholder="请输入姓名" maxlength="50" required></label>
 <label>密码<input name="password" type="password" autocomplete="${create?'new':'current'}-password" placeholder="至少 10 位" minlength="10" maxlength="128" required></label>
 ${create?'<label>确认密码<input name="verify" type="password" autocomplete="new-password" placeholder="再次输入密码" required></label>':''}
 <div id="loginError" class="feedback" role="alert"></div><button class="btn primary full">${create?'提交注册申请':'进入工作台'}${icon('arrow')}</button></form></div></div></main>`;
 $('#login').onsubmit=async e=>{
  e.preventDefault();const f=e.target,d=Object.fromEntries(new FormData(f));
  if(create&&d.verify!==d.password)return fail(Error('两次输入的密码不一致。'));
  const btn=$('button.full',f);btn.disabled=true;$('#loginError').textContent='';
  try{session=await api(create?'register':'session',{name:d.name,password:d.password});if(create){const msg=session.notice;session=null;loginPage();$('#login [name=name]').value=d.name;$('#loginError').className='note';$('#loginError').textContent=msg;return}await update()}
  catch(err){fail(err)}finally{btn.disabled=false}
 };
}
paths.members=paths.roles;
paths['model-access']='M12 3 3 8l9 5 9-5-9-5 M3 12l9 5 9-5 M3 16l9 5 9-5';
const labels={members:'公司成员',home:'工作台',keys:'我的 Key',chat:'AI 对话',studio:'生图工作室',projects:'项目管理',retro:'项目复盘',limit:'额度管理',roles:'角色管理',access:'分组权限','model-access':'模型权限',approvals:'申请审批',audit:'操作记录',account:'账号设置',reports:'费用排行榜'};
function navGroups(){
 const manager=D.me.company||D.projects.some(p=>p.can_review);
 return [['工作空间',['home','keys','chat','studio']],['项目与费用',[...(manager||D.projects.length?['projects']:[]),...(manager?['retro']:[]),'reports',...(D.me.leader?['limit']:[])]],...(D.me.admin?[['企业管理',['approvals','members','roles','access','model-access','audit']]] :D.me.leader?[['企业管理',['approvals','members','access','model-access']]]:D.me.hr?[['企业管理',['approvals','members']]]:[])];
}
function draw(){
 window.portalTools?.reset();
 const nav=navGroups(),p=location.pathname.slice(base.length).replace(/\/$/,'')||'home';
 page=p==='account'||nav.some(n=>n[1].includes(p))?p:'home';
 if(p!==page)history.replaceState(null,'',url(page));
 const count=inboxCount();
 document.title=labels[page]+' · '+window.workspaceName;
 const rows=nav.map(([name,items])=>`<div class="navTitle">${name}</div>${items.map(k=>`<a href="${url(k)}" data-nav class="navItem ${k===page?'active':''}" ${k===page?'aria-current="page"':''}>${icon(k)}${labels[k]}${k==='approvals'&&count?tag(count,'warn'):''}</a>`).join('')}`).join('');
 $app.innerHTML=`<div class="layout"><aside>${brand}<nav>${rows}</nav><div class="sideFoot"><a href="${url('account')}" data-nav class="profile"><b class="avatar">${esc(D.me.name.slice(-1))}</b><span>${esc(D.me.name)}<small>${role()}</small></span>${icon('account')}</a>${button('退出登录','logout','','lite','out')}</div></aside><button class="scrim" data-act="menu" aria-label="关闭菜单"></button>
 <div class="frame"><header><div class="row"><button type="button" class="btn lite menuBtn" data-act="menu" aria-label="打开菜单">${icon('menu')}</button><h1>${labels[page]}</h1></div><div class="row"><span class="sync ${D.config.stale?'stale':''}">${D.config.stale?'账单同步延迟':'更新于 '+when(D.config.refreshed).slice(11)}</span><button class="btn lite" data-act="refresh" title="刷新数据" aria-label="刷新数据">${icon('refresh')}</button><a class="avatar mini" data-nav href="${url('account')}">${esc(D.me.name.slice(-1))}</a></div></header>
 <main id="content"></main></div></div>`;
 const root=$('#content');
 const views={home:homePage,keys:keyPage,projects:projectPage,limit:limitPage,roles:rolesPage,access:accessPage,approvals:approvalPage,audit:auditPage,account:accountPage};
 if(page==='model-access')return window.renderModelAccess(root);
 if(page==='members')return window.renderMembers(root,D);
 if(page==='reports')return window.showStatement(root);
 if(page==='retro')return showRetro(root);
 if(['chat','studio'].includes(page))return window.portalTools.render(root,page,D);
 root.innerHTML=views[page]();
 if(D.config.stale)root.insertAdjacentHTML('afterbegin','<div class="alert">计费数据同步延迟，当前金额可能尚未更新。</div>');
}
async function update(withSession=false){
 const seq=++generation;
 if(withSession)session=await api('session');
 const next=await api('overview');
 if(seq!==generation)return;
 D=next;draw();
 clearTimeout(refreshId);refreshId=setTimeout(poll,45000);
}
async function poll(){
 if(!D)return;
 if(!document.hidden&&!modal.open&&!busy&&['home','approvals','projects','limit','keys'].includes(page)&&!$('input:focus')&&!$('.search')?.value&&!$('.layout.open')){
  try{await update(page==='keys');return}catch(e){fail(e)}
 }
 if(D)refreshId=setTimeout(poll,45000);
}
function go(path){
 if(!D)return;
 history.pushState(null,'',path);generation++;window.scrollTo(0,0);draw();
 if(['projects','keys','limit','approvals','access','roles'].includes(page))update(page==='keys').catch(fail);
}
function stateLabel(e){
 if(!e)return tag('未开通');
 if(e.deleted)return tag('已删除','bad');
 return e.status==='active'?tag('正常','ok'):e.status==='budget_paused'?tag('额度用尽','bad'):tag(({inactive:'已停用',expired:'已过期',quota_exhausted:'额度耗尽'})[e.status]||e.status,'warn');
}
function ratio(b){return b.cap===null?0:b.cap?b.spend/b.cap:1}
function bar(b,withAmt=true){
 if(!b)return '—';
 if(b.personal_only)return '<b>'+yuan(b.spend)+'</b><small>仅本人在本项目内的累计费用</small>';
 if(b.limited)return '<div class="bar"><div class="spread"><b>'+yuan(b.spend)+'</b><span>/ '+yuan(b.cap)+'</span></div><small>可见范围费用 / 项目总预算</small></div>';
 const r=ratio(b),type=r>=1?'bad':r>=.8?'warn':'ok';
 return `<div class="bar ${type}">${withAmt?`<div class="spread"><b>${yuan(b.spend)}</b><span>/ ${yuan(b.cap)}</span></div>`:''}${b.cap!==null?`<progress max="100" value="${Math.min(100,r*100)}"></progress><div class="spread"><span>${r>=1?'已用尽':r>=.95?'即将用尽':r>=.8?'用量提醒':'已用'} ${(r*100).toFixed(1)}%</span><span>${r>1?'超出 '+yuan(b.spend-b.cap):'剩余 '+yuan(b.cap-b.spend)}</span></div>`:''}${b.missing?tag(b.missing+' 笔待计价','warn'):''}</div>`;
}
const metric=(name,value,sub='')=>`<div class="metric"><span>${esc(name)}</span><strong>${esc(value)}</strong><small>${esc(sub)}</small></div>`;
const metrics=(...m)=>`<div class="metrics">${m.join('')}</div>`;
const table=(cols,rows,none='暂无记录')=>rows.length?`<div class="scroll"><table class="data"><thead><tr>${cols.map(n=>`<th>${esc(n)}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>`<tr>${r.map((v,i)=>`<td data-heading="${esc(cols[i])}">${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`:empty(none);
const search=(hint='搜索员工')=>`<input type="search" class="search" aria-label="${hint}" placeholder="${hint}">`;
const actions=(...btns)=>`<div class="actions">${btns.join('')}</div>`;
const caption=(text,sub)=>`<b>${esc(text)}</b><small>${esc(sub)}</small>`;

function trend(){
 const count=Number(D.config.server_time.slice(8,10)),daily=D.daily;
 const items=Array.from({length:count},(_,i)=>daily.find(r=>Number(r.day.slice(-2))===i+1)||{cost:0,tokens:0,calls:0});
 const max=Math.max(0.01,...items.map(d=>d.cost));
 const x=i=>8+584*(i+.5)/count,y=v=>135-118*v/max;
 const curve=items.map((d,i)=>`${i?'L':'M'}${x(i)} ${y(d.cost)}`).join(' ');
 return `<div class="trend"><svg role="img" aria-label="本月每日人民币消耗折线图" viewBox="0 0 600 150" preserveAspectRatio="none">
 <defs><linearGradient id="area" x2="0%" y2="100%"><stop stop-color="#277bf9" stop-opacity=".23"/><stop offset="1" stop-color="#277bf9" stop-opacity="0"/></linearGradient></defs>
 ${[17,76,135].map(h=>`<path d="M0 ${h}H600" stroke="#dce8f3" stroke-dasharray="4 5"/>`).join('')}
 <path d="${curve} L${x(count-1)} 136 H${x(0)}Z" fill="url(#area)"/><path d="${curve}" fill="none" stroke="#1973ea" stroke-width="2.6" vector-effect="non-scaling-stroke"/>
 ${items.map((d,i)=>`<circle cx="${x(i)}" cy="${y(d.cost)}" r="3.2" stroke="white" stroke-width="1.7" fill="#1973ea"/><rect x="${x(i)-292/count}" width="${584/count}" y="0" height="145" fill="transparent"><title>${i+1} 日  ${yuan(d.cost)} · ${tokens(d.tokens)} Token · ${num(d.calls)} 次</title></rect>`).join('')}</svg>
 <div class="spread muted"><span>1 日</span><span>峰值 ${yuan(Math.max(...items.map(d=>d.cost)))}</span><span>今天</span></div></div>`;
}
function homePage(){
 const e=me(),p=project(e?.project),b=balance(e),rows=D.daily,primary=D.keys.find(k=>k.primary_key),today=rows.find(r=>r.day===D.config.server_time.slice(0,10));
 const budgetView=b?.personal_only?box(head('本人项目用量',p.name+' · 在组期间',stateLabel(e))+bar(b)+'<p>使用项目共享预算，个人月额度暂停生效。</p>'):
 b?.limited?box(head('共享项目预算',p.name,stateLabel(e))+bar(b)+'<p>额度控制按实际费用执行。</p>'):null;
 const n=inboxCount();
 const warn=D.me.leader?D.staff.filter(v=>!v.deleted&&!v.project&&ratio(balance(v))>=.8).length+D.projects.filter(v=>!v.end_at&&ratio(D.balances[v.id])>=.8).length:0;
 const hero=`<div class="hero"><div><div class="eyebrow">${D.config.month.slice(0,7).replace('-',' 年 ')} 月 · 个人概览</div>
 <h2>${esc(D.me.name)}，你好</h2><p>${p?esc(p.name)+' · 共享项目总预算':e?'当前使用个人月额度':'申请默认 Key 后即可使用 AI 工具。'}</p></div><div class="art"></div></div>`;
 const top=actions(n&&(D.me.leader||D.me.hr)?link(n+' 项待审批','approvals','btn soft'):'',warn?link(warn+' 项预算已用 80% 以上','limit','btn amber'):'');
 return hero+(n||warn?top:'')+
 metrics(metric('本月个人费用',yuan(total(rows,'cost')),'今日 '+yuan(today?.cost||0)),metric('本月 Token',tokens(total(rows,'tokens')),'输入、输出及缓存合计'),metric('请求次数',num(total(rows,'calls')),'主 Key 和子 Key 合计'),metric('可用 Key',D.keys.filter(k=>k.status==='active').length+' / '+D.keys.length,primary?.group_name||'暂无默认 Key'))+
 `<div class="split">${box(head('每日费用','本月个人用量 · 人民币',link('查看明细','reports','btn lite'))+trend())}
 ${budgetView||box(head(p?'项目共享预算':'个人月额度',p?p.name+' · 项目累计已用':'本月已使用',stateLabel(e))+(b?`<div class="money">${yuan(b.spend)}</div>${bar(b,false)}<p>${p?'项目总预算':'月度上限'}　${yuan(b.cap)}</p><small>${p?'成员共同使用，个人额度暂不生效。':'按北京时间每月 1 日重新计算。'}</small>`:link('申请默认 Key','keys','btn primary')))}</div>`+
 box(head('常用功能')+`<div class="quick">${[['chat','AI 对话','使用本人的 Key 开始对话'],['studio','生图工作室','生成图片或编辑参考图'],['keys','管理 Key','复制 Key、切换分组']].map(([k,t,h])=>`<a href="${url(k)}" data-nav><i>${icon(k)}</i><span>${caption(t,h)}</span>${icon('arrow')}</a>`).join('')}</div>`);
}
function keyPage(){
 const e=me(),main=D.keys.find(k=>k.primary_key);
 const invite=session.request?.status==='pending'?'申请已提交，等待管理员审批。':session.request?.status==='rejected'?'申请被拒绝。'+(session.request.reason||'可重新提交申请。'):session.can_reapply?'原默认 Key 已删除，可重新申请。':'你还没有可用的默认 Key。';
 const list=!main?box(head('默认 Key',invite,session.request?.status==='pending'?'':button(session.can_reapply?'重新申请':'申请默认 Key','request','','primary'))):box(
 head('我的 Key','默认 Key 和子 Key 共同计费，可持有 1 把默认 Key 和 2 把子 Key。',D.keys.length<3&&main.status==='active'&&e?.can_create_children?button('新建子 Key','create','','primary','add'):'')+
 D.keys.map(k=>`<div class="keyLine"><div class="keyInfo"><i>${icon('keys')}</i><div><div class="row"><b>${esc(k.label)}</b>${tag(k.primary_key?'默认 Key':'子 Key',k.primary_key?'blue':'')}</div><small>${esc(k.group_name||'分组已下线')}</small></div></div>${stateLabel(k)}
 ${actions(main.status==='active'?button('复制','copy',k.id,'','copy'):'',main.status==='active'?button('切换分组','switch',k.id,'soft'):'',!k.primary_key&&main.status==='active'?button('删除','delete',k.id,'danger'):'')}</div>`).join('')+
 (e?.status==='budget_paused'?`<div class="alert">${e.project?'项目总预算已用尽，追加足够预算后自动恢复。':'个人月额度已用尽，追加额度或进入下个月后可自动恢复。'}</div>`:''));
 return list+box(head('API 调用地址',D.config.api_base,button('复制地址','url','','','copy')))+
 (e?box(head('可用分组','个人与项目授权合并生效。')+`<div class="groupInfo">${groups(D.allowed).map(g=>`<div><b>${esc(g.label)}</b> ${tag(!g.requires_grant?'基础':e.personal.includes(g.id)?'个人授权':'项目授权',g.requires_grant?'blue':'ok')}<small>${esc(g.description)}</small></div>`).join('')}</div>`):'');
}

function projectPage(){
 const adm=D.me.leader,active=D.projects.filter(p=>!p.end_at),past=D.projects.filter(p=>p.end_at);
 return healthPanel(active)+head('进行中的项目','一名员工同一时间只计入一个项目。PM 需要加入成员名单才会使用项目额度。',adm?button('新建项目','project','','primary','add'):'')+
 (active.map(p=>{
 const id=p.id,b=D.balances[id],has=p.manager_access,member=p.members?.map(i=>D.staff.find(e=>e.root===i)?.name||'已离职').join('、'),apply=D.topups.find(i=>i.project===id&&i.state==='pending');
 if(!p.can_review)return box(head(p.name,'在组期间使用项目共享预算，个人月额度暂停。')+bar(b)+link('我的费用','reports','btn soft'));
 return box(head(p.name,`PM　${p.manager||'待指定'}　·　${p.members?.length??p.count} 人　·　${when(p.start_at,false)} 起`,p.can_review?button('项目复盘','retro',id,'soft','retro'):'')+
 `<div class="split tight"><div>${has?`<p class="names">${esc(member||'还没有添加项目成员')}</p>`:''}<div class="actions">${tag('四个基础分组')+groups(p.grants).map(g=>tag(g.label,'blue')).join('')}</div></div><div><small>全周期共享预算</small>${bar(b)}</div></div>`+
 (has?`<div class="line">${actions(button('管理成员','members',id),adm?button('项目设置','project',id):'',D.me.leader?button('分组授权','permissions',id):'',(D.me.admin||D.me.leader)?button('模型授权','modelProject',id):'',b.cap!==null?adm?button('追加预算','topup',id):apply?tag('已申请追加','warn'):button('申请追加','apply_extra',id):'',adm?button('归档','archive',id,'lite'):'')}</div>`:''));
 }).join('')||box(empty('暂无进行中的项目')))+
 (past.length?box(head('已归档项目','已停止计入新费用，保留历史用量。')+
 table(['项目','周期','PM',''],past.map(p=>[esc(p.name),when(p.start_at,false)+' 至 '+when(p.end_at,false),esc(p.manager||'—'),button('查看复盘','retro',p.id,'soft')]))):'')+
 (D.topups.length?extraTable(false):'')+
 (D.history.length?box(head('项目追加记录','计入项目全周期，不随月份清零。')+table(['时间','项目','追加金额','操作人'],D.history.map(a=>[when(a.created_at),esc(a.name),yuan(a.amount),esc(a.actor)]))):'');
}
async function showRetro(root){
 const choices=D.projects.filter(p=>p.can_review);
 if(!choices.length){root.innerHTML=box(empty('创建项目后即可查看复盘。'));return}
 const current=choices.find(p=>p.id===new URLSearchParams(location.search).get('project'))||choices[0];
 root.innerHTML=`<div class="row between"><label class="row projectSelect">项目<select id="retroSelect">${choices.map(p=>`<option value="${p.id}" ${p===current?'selected':''}>${esc(p.name)}${p.end_at?' · 已归档':''}</option>`).join('')}</select></label>${link('项目管理','projects','btn lite')}</div><div id="review">${empty('正在汇总项目用量…')}</div>`;
 $('#retroSelect').onchange=e=>go(url('retro')+'?project='+e.target.value);
 const mount=$('#review');
 try{
  const result=await api('retro?project='+current.id);
  if(!mount.isConnected)return;
  window.renderRetro(mount,{...result,updated:when(result.updated)});
  const b=D.balances[current.id];
  mount.insertAdjacentHTML('afterend',box(head('成员参与记录','用量按成员的实际在组时间统计，复盘中保留已离开成员。')+
   table(['成员','加入时间','退出时间'],result.periods.map(r=>[esc(r.name),when(r.joined),r.left_at?when(r.left_at):tag('在组','ok')]))));
  mount.insertAdjacentHTML('beforebegin',box(head('项目全周期预算','累计追加 '+yuan(b.extra)+' · 只反映完整周期，不随下方日期筛选变化。')+bar(b)));
  if(b.limited)mount.insertAdjacentHTML('beforebegin','<div class="note">下方统计和导出只包含你有权查看的费用。项目预算按实际入账金额扣减。</div>');
  if(result.estimated)mount.insertAdjacentHTML('beforebegin','<div class="note">费用按员工实际入组和退组时间归集。</div>');
  if(result.missing)mount.insertAdjacentHTML('beforebegin',`<div class="alert">${num(result.missing)} 条请求待计价，已计入 Token，费用暂未包含这些请求。</div>`);
 }catch(e){mount.textContent='项目用量读取失败，请刷新页面。';fail(e)}
}
function limitPage(){
 const active=D.projects.filter(p=>!p.end_at);
 const people=D.staff.slice().sort((a,b)=>Number(!!a.project)-Number(!!b.project)||ratio(balance(b))-ratio(balance(a)));
 return box(head('公司默认月额度','适用于未入组、未单独配置的员工。北京时间每月 1 日重置。',button('设置默认额度','default','','primary'))+
 `<div class="money">${yuan(D.config.monthly)}<small>每人每月 · 人民币</small></div><div class="note">费用入账后自动检查。达到上限会暂停默认 Key 和所有子 Key，正在处理的调用仍可能产生少量费用。个人追加仅当月有效，项目追加持续到项目归档。</div>`)+
 box(head('项目总预算','所有成员共享项目全周期预算，跨月累计，个人额度暂停生效。',link('管理项目','projects','btn lite'))+
 table(['项目','初始预算','累计追加','累计使用 / 总预算','操作'],active.map(p=>{
 const b=D.balances[p.id];return [caption(p.name,p.members.length+' 人'),yuan(b.base),yuan(b.extra),bar(b),actions(button('设置','project',p.id),b.cap!==null?button('追加','topup',p.id,'soft'):'')];
 }),'暂无项目'))+
 box(head('员工额度','离开项目后恢复个人设置，项目期间的费用不会转回个人。',search())+
 table(['员工','额度规则','个人月额度','本月个人额度使用','操作'],people.map(e=>{
 const b=D.balances['u:'+e.root],p=project(e.project);
 return [caption(e.name,p?.name||'个人'),tag(e.special?'单独设置':'公司默认',e.special?'blue':''),yuan(b.base)+(b.extra?`<small>已追加 ${yuan(b.extra)}</small>`:''),p?tag('项目共享中')+`<small>入组前已用 ${yuan(b.spend)}</small>`:bar(b),actions(button('设置','quota',e.root),!p&&b.cap!==null?button('追加','topup',b.owner,'soft'):'')];
 })));
}
function accessPage(){
 const chips=ids=>groups(ids).map(g=>tag(g.label,'blue')).join(' ')||'—';
 return box(head('分组权限','四个基础分组默认开放。其他分组跟随 Sub2 同步，需由管理员授权。')+actions(...D.groups.filter(g=>!g.requires_grant).map(g=>tag(g.label,'ok'))))+
 box(head('项目授权','新成员自动继承，退组后收回项目提供的权限。',link('项目管理','projects','btn lite'))+
 table(['项目','额外授权','操作'],D.projects.filter(p=>!p.end_at).map(p=>[esc(p.name),chips(p.grants),button('设置授权','permissions',p.id,'soft')]),'暂无项目'))+
 box(head('个人授权','单独授予的权限在退组时保留。',search())+
 table(['员工','默认 Key 当前分组','个人额外授权','项目额外授权','操作'],D.staff.map(e=>[
 caption(e.name,project(e.project)?.name||'未入组'),esc(e.deleted?'已删除':e.label||'分组已下线'),chips(e.personal),chips(project(e.project)?.grants||[]),button('设置授权','personal',e.root)])));
}
function extraTable(review){
 return box(head('项目预算追加申请')+table(['项目 / 申请人','申请金额','申请原因','审批状态','审批人 / 意见'],D.topups.map(a=>[
 caption(a.title,(a.name||'—')+' · '+when(a.created_at)),yuan(a.amount),esc(a.reason),
 review&&a.state==='pending'?actions(button('同意','approve_extra',a.id,'soft'),button('拒绝','reject_extra',a.id,'danger')):
 tag(({pending:'待审批',approved:'已通过',rejected:'已拒绝',closed:'已关闭'})[a.state],a.state==='approved'?'ok':''),a.reviewer?caption(a.reviewer+' · '+when(a.reviewed_at),a.decision_note):'—'])));
}
function inboxCount(){return D.accounts.filter(i=>i.state==='pending').length+(D.me.leader?D.pending.length+D.topups.filter(i=>i.state==='pending').length:0)}
function rolesPage(){
 const active=D.reviewers.filter(r=>r.leader||r.assigned);
 const leaders=D.reviewers.filter(r=>r.leader),hr=D.reviewers.filter(r=>r.assigned);
 return box(head('管理角色','不同角色可以兼任，调整后即时生效。',actions(button('指定管理员','leaderAdd','','primary','add'),button('指定人事','hrAdd','','soft','add')))+
 `<div class="groupInfo"><div><b>最高管理员</b> ${tag(D.me.name,'blue')}<small>管理全部角色、公司默认和个人额度、分组和模型权限、默认 Key 与所有项目。</small></div><div><b>管理员</b> ${tag(leaders.length+' 人','ok')}<small>管理成员、项目、分组权限、模型权限和额度，处理全部申请。不能查看最高管理员信息或操作记录。</small></div><div><b>人事</b> ${tag(hr.length+' 人','ok')}<small>审批新员工账号，查看最近 90 天的审批记录、公司费用和所有项目复盘。</small></div><div><b>项目经理</b><small>在项目设置中指定，负责本项目成员、复盘和追加预算申请。</small></div></div>`)+
 box(head('已授权人员','撤销角色后保留员工账号和其他独立权限。',search())+table(['姓名','角色','调整权限'],active.map(a=>[
 esc(a.title),(a.leader?tag('管理员','blue'):'')+(a.assigned?tag('人事','ok'):''),actions(a.leader?button('撤销管理员','leaderRemove',a.employee,'danger'):'',a.assigned?button('撤销人事','hrRemove',a.employee,'danger'):'')]),'暂未指定其他管理员或人事'));
}
function healthPanel(active){
 if(!D.me.company)return '';
 const todo=D.topups.filter(i=>i.state==='pending');
 const alerts=active.filter(p=>!D.balances[p.id].limited&&ratio(D.balances[p.id])>=.8);
 const slots=active.filter(p=>!p.manager).length;
 return metrics(metric('进行中',active.length+' 个项目',slots+' 个待指定 PM'),metric(D.me.admin?'项目累计费用':'可见项目费用',yuan(active.reduce((n,p)=>n+D.balances[p.id].spend,0)),'仅计进行中的项目'),metric('预算预警',alerts.length+' 个项目','已用达到 80%'),metric('等待审批',todo.length+' 笔','项目追加申请'))+
 (active.length?box(head('项目概览','按最近 7 个完整自然日估算剩余天数。新项目按已完成的自然日计算。',todo.length?link('去审批','approvals','btn soft'):search('搜索项目或 PM'))+
 table(['项目 / PM','近 7 天用量','累计费用 / 总预算','预计可用',''],active.slice().sort((a,b)=>ratio(D.balances[b.id])-ratio(D.balances[a.id])).map(p=>{
  const b=D.balances[p.id],days=b.cap===null||!p.week_spend?null:Math.max(0,(b.cap-b.spend)*p.week_days/p.week_spend);
  return [caption(p.name,p.manager||'待指定 PM'),caption(yuan(p.week_spend),p.week_days?p.week_days+' 天 · '+tokens(p.week_tokens)+' Token':'暂无完整自然日'),bar(b),b.limited?'—':b.cap===null?'不限额':ratio(b)>=1?tag('已用尽','bad'):days===null?'待估算':tag(days<1?'不足 1 天':Math.floor(days)+' 天',days<3?'warn':'ok'),button('复盘','retro',p.id,'soft')];
 }))):'');
}

function approvalPage(){
 const signup=box(head('员工账号申请','通过账号申请时，自动开通并绑定默认 Key。')+
 table(['员工姓名','申请时间','处理'],D.accounts.filter(i=>i.state==='pending').map(a=>[esc(a.title),when(a.created_at),actions(button('通过','signupYes',a.id,'soft'),button('拒绝','signupNo',a.id,'danger'))]),'没有待审批的账号申请'));
 const log=box(head('账号审批记录','最近 90 天',search('搜索员工或审批人'))+
 table(['姓名','结果','审批人','时间','理由'],D.accounts.filter(i=>i.state!=='pending').map(a=>[esc(a.title),a.state==='approved'?tag('已通过','ok'):tag('已拒绝','bad'),esc(a.reviewer),when(a.reviewed_at),esc(a.reason||'—')])));
 if(!D.me.leader)return signup+log;
 return signup+(D.pending.length?box(head('存量账号开通与补发','仅处理原有账号缺少默认 Key 或删除后需要补发的情况。')+
 table(['申请人','类型','申请时间','操作'],D.pending.map(a=>[esc(a.name),tag(a.is_reissue?'补发':'首次开通','blue'),when(a.created_at),actions(button('同意','approve',a.id,'soft'),button('拒绝','reject',a.id,'danger'))]),'暂无待补发申请')):'')+extraTable(true)+log;
}
function auditPage(){
 return box(head('最近 100 条管理记录','记录额度调整、项目成员、授权和自动暂停恢复。',search('搜索操作记录'))+
 table(['时间','操作人','操作','详情'],D.audit.map(i=>[when(i.performed),esc(i.actor),tag(i.action),esc(i.detail)])));
}
function accountPage(){
 return box(head(D.me.name,role()+' · 企业工作台员工账号',button('修改密码','password','','primary')))+box(head('登录状态','登录会话有效期为 7 天。修改密码后，所有设备都需要重新登录。',button('退出登录','logout','','danger')));
}

function dialog(title,html,send,submit='保存',danger=false){
 modal.innerHTML=`<form><div class="spread"><h2 id="dialogTitle">${esc(title)}</h2><button type="button" class="btn lite" data-act="close" aria-label="关闭">${icon('close')}</button></div>${html}<div class="feedback" role="alert"></div>
 <div class="actions end">${button('取消','close')}<button class="btn ${danger?'red':'primary'} confirm">${esc(submit)}</button></div></form>`;
 $('form',modal).onsubmit=async evt=>{
  evt.preventDefault();if(busy)return;
  const f=evt.target;busy=true;$('.confirm',f).disabled=true;$('.feedback',f).textContent='';
  try{
   const data=new FormData(f);const result=await send(Object.fromEntries(data),data);
   modal.close();
   if(result?.signed_out){logoutLocal();tell('请使用新密码登录。');return}
   tell(result?.moved?`已保存，${result.moved} 把 Key 已退回基础分组`:result?.notice||'已保存');
   await update(true);
  }catch(e){fail(e)}finally{busy=false;$('.confirm',f).disabled=false}
 };
 modal.showModal();
}
const field=(label,k,v='',extra='required')=>`<label>${esc(label)}<input name="${k}" value="${esc(v)}" ${extra}></label>`;
const moneyField=(value=null,add=false)=>field(add?'追加金额（元）':'月额度（元）',add?'amount':'monthly',value,`type="number" inputmode="decimal" step="0.01" min="${add?'0.01':'0'}" max="99999999999.99" ${add?'required':'placeholder="留空为不限额"'}`);
const select=(label,k,items,val)=>`<label>${esc(label)}<select name="${k}">${items.map(([x,n])=>`<option value="${esc(x)}" ${x===val?'selected':''}>${esc(n)}</option>`).join('')}</select></label>`;
const checkList=(items,selected,key)=>`<div class="checkList">${items.map(([id,name,info])=>`<label><input type="checkbox" name="${key}" value="${id}" ${selected.includes(id)?'checked':''}><span>${esc(name)}<small>${esc(info||'')}</small></span></label>`).join('')||empty('暂无可选项')}</div>`;

function previewBudget(kind,p,e){
 const f=$('form',modal),entry=f.elements.monthly,mode=f.elements.mode;
 const hint=document.createElement('div');
 hint.id='impact';hint.setAttribute('aria-live','polite');
 $('.feedback',f).before(hint);
 const refresh=()=>{
  hint.textContent='';hint.className='note';
  if(!entry.disabled&&!entry.validity.valid)return;
  const base=mode?.value==='default'?D.config.monthly:mode?.value==='unlimited'||!entry.value?null:Number(entry.value);
  const cap=b=>base===null?null:(Math.round(base*100)+Math.round(b.extra*100))/100;
  if(kind==='project'){
   const b=D.balances[p.id],limit=cap(b),stopped=limit!==null&&b.spend>=limit;
   if(b.limited){hint.textContent='调整后总预算 '+yuan(limit)+'。可见范围已用 '+yuan(b.spend)+'。预算控制按实际费用执行。';return}
   hint.className=stopped?'alert':'note';
   hint.textContent='已用 '+yuan(b.spend)+'，历次追加 '+yuan(b.extra)+'。保存后总预算 '+yuan(limit)+'。'+
    (stopped?'已达到上限，项目内 '+p.members.length+' 人的可用 Key 将暂停。':limit===null?'项目成员不受费用上限限制。':'预计剩余 '+yuan(limit-b.spend)+'。');
   if(stopped&&p.members.length)hint.textContent+=' 成员包括 '+D.staff.filter(x=>p.members.includes(x.root)).map(x=>x.name).join('、')+'。';
   return;
  }
  const people=kind==='default'?D.staff.filter(a=>!a.deleted&&!a.project&&!a.special):[e];
  const pause=[],resume=[];
  for(const a of people){
   const b=D.balances['u:'+a.root],limit=cap(b);
   if(!b||a.deleted||a.project)continue;
   if(a.status==='active'&&limit!==null&&b.spend>=limit)pause.push(a.name);
   if(a.status==='budget_paused'&&(limit===null||!b.missing&&b.spend<limit))resume.push(a.name);
  }
  const b=e&&D.balances['u:'+e.root];
  hint.className=pause.length?'alert':'note';
  hint.textContent=(b?'本月个人已用 '+yuan(b.spend)+'，追加 '+yuan(b.extra)+'，调整后个人上限 '+yuan(cap(b))+'。':'本次适用于 '+people.length+' 名未入组员工。')+
   (pause.length?'预计暂停 '+pause.length+' 人的 Key，包括 '+pause.join('、')+'。':'')+
   (resume.length?'预计解除 '+resume.length+' 人的额度暂停，包括 '+resume.join('、')+'。':'')+
   (!pause.length&&!resume.length?'预计没有可用状态变化。':'');
 };
 f.addEventListener('input',refresh);f.addEventListener('change',refresh);refresh();
}
function openAction(act,id){
 const p=project(id),r=Number(id),e=D.staff.find(x=>x.root===r),rev=D.config.revision;
 const change=(x={})=>api('change',{revision:rev,action:act,...x});
 const own=(x={})=>api('own',{action:act,id:r,...x});
 const basic='撤销权限后，正在使用该分组的 Key 会退回可用的基础分组。仍有其他授权来源时保留。';
 const choices=D.staff.filter(x=>!x.deleted).map(x=>[x.root,x.name]);
 switch(act){
 case 'signupYes':case 'signupNo':{
  const a=D.accounts.find(v=>v.id===r),yes=act==='signupYes';
  return dialog(yes?'通过员工账号申请':'拒绝员工账号申请','<p>'+esc(a.title)+' · '+when(a.created_at)+'</p>'+(yes?'<p>同时开通员工账号和普通分组的默认 Key。</p>':field('拒绝理由（申请人可见）','reason','','maxlength="300"')),
   d=>api('signup-review',{id:r,approve:yes,reason:d.reason||''}),yes?'通过申请':'拒绝申请',!yes);
 }
 case 'hrAdd':case 'leaderAdd':{
  const lead=act==='leaderAdd',label=lead?'管理员':'人事',choices=D.reviewers.filter(x=>!(lead?x.leader:x.assigned));
  if(!choices.length)return tell('暂时没有可添加的员工。');
  return dialog('指定'+label,select('选择员工账号','employee',choices.map(x=>[x.employee,x.title]),choices[0].employee)+'<p>'+(lead?'可以管理成员、项目、分组和额度并处理全部申请。':'可以审核注册、管理公司成员，并查看公司费用和项目复盘。')+'其他已授权人员的权限保留。</p>',
   d=>api('role',{employee:d.employee,role:lead?'leader':'hr',enabled:true}),'确认授权');
 }
 case 'hrRemove':case 'leaderRemove':{
  const lead=act==='leaderRemove',label=lead?'管理员':'人事',h=D.reviewers.find(x=>x.employee===id);
  return dialog('撤销'+label+'权限','<p>确认撤销 '+esc(h.title)+' 的'+label+'权限？保留员工账号和其他角色。</p>',()=>api('role',{employee:id,role:lead?'leader':'hr',enabled:false}),'确认撤销',true);
 }
 case 'project':
  dialog(p?'项目设置':'新建项目',field('项目名称','name',p?.name,'maxlength="60" required')+
   (p?.pm_private?'<small>项目经理已指定。</small>':select('项目经理（PM）','pm',[['','暂不指定'],...choices],p?.pm||''))+moneyField(p?.budget).replace("月额度（元）","项目初始预算（元）")+
   '<small>指定 PM 不会自动加入项目。初始预算加历次追加构成全周期总预算，留空表示不限额。</small>',
   d=>change({project:id||null,name:d.name,pm:Number(d.pm)||null,budget:d.monthly||null}));
  if(p)previewBudget(act,p);
  return;
 case 'members':{
   const items=D.staff.filter(x=>x.project===id||(!x.project&&!x.deleted)).map(x=>[x.root,x.name,x.project?'已加入此项目':'当前使用个人额度']);
   dialog(p.name+' · 管理成员','<p>仅列出本项目和未入组员工。移出后，个人额度恢复生效，历史费用仍归此项目。</p>'+search()+checkList(items,p.members,'members'),
    (_,fd)=>change({project:id,members:fd.getAll('members').map(Number)}));
   return;
 }
 case 'permissions':case 'personal':{
   const rights=(p?p.grants:e.personal).filter(g=>groups([g]).length);
   const extra=D.groups.filter(g=>g.requires_grant).map(g=>[g.id,g.label,!p&&project(e.project)?.grants.includes(g.id)?'项目已授权，勾选可另行保留个人权限':g.description]);
   return dialog((p?.name||e.name)+(p?' · 项目授权':' · 个人授权'),'<p>四个基础分组默认开放。'+basic+'</p>'+checkList(extra,rights,'groups'),
    (_,fd)=>change({...(p?{project:id}:{root:r,before:rights}),groups:fd.getAll('groups').map(Number)}));
 }
 case 'archive':
  return dialog('归档项目',`<p>确认归档「${esc(p.name)}」？所有成员退出项目，项目授权同步收回，历史复盘保留。归档后不能继续添加成员或追加费用。</p>`,()=>change({project:id}),'归档项目',true);
 case 'default':
  dialog('公司默认月额度',moneyField(D.config.monthly)+'<small>留空表示不限额。已单独配置或已入组的员工不受影响。本月已有追加的员工保留追加金额。</small>',d=>change({monthly:d.monthly||null}));
  return previewBudget(act);
 case 'quota':{
   const b=D.balances['u:'+r],mode=e.special?b.base===null?'unlimited':'specific':'default';
   dialog(e.name+' · 个人额度',select('额度来源','mode',[['default','跟随公司默认 · '+yuan(D.config.monthly)],['specific','单独设置上限'],['unlimited','个人不限额']],mode)+moneyField(b.base)+
    (e.project?'<small>员工在项目期间使用共享额度，退出后生效。</small>':''),
    d=>change({root:r,mode:d.mode,monthly:d.monthly||null}));
   const sel=$('[name=mode]',modal),f=$('[name=monthly]',modal);
   sel.onchange=()=>{f.required=sel.value==='specific';f.disabled=!f.required;f.parentElement.hidden=f.disabled;f.placeholder='输入上限，0 元即暂停'};sel.onchange();
   return previewBudget(act,null,e);
 }
 case 'apply_extra':case 'topup':{
   const request=act==='apply_extra',b=D.balances[id],target=p?.name||D.staff.find(a=>'u:'+a.root===id).name;
   dialog(target+(request?' · 申请追加':p?' · 追加项目预算':' · 当月追加'),bar(b)+
    `<p>${p?'项目累计':'本月'}已追加 ${yuan(b.extra)}。${p?'追加计入项目总预算，跨月保留至归档。':'本次仅当月有效，每月 1 日恢复原月额度。'}</p>`+moneyField(null,true)+
    '<div id="projection" class="note" aria-live="polite"></div>'+
    (request?field('申请理由','reason','','required maxlength="240"'):''),
    d=>change({amount:d.amount,...(request?{project:id,reason:d.reason}:{owner:id})}),request?'提交申请':'确认追加');
   const f=$('[name=amount]',modal);
   f.oninput=()=>{
    const cents=Math.round(b.cap*100)+Math.round(Number(f.value||0)*100),delta=cents-Math.floor(b.spend*100+1e-7);
    if(b.limited){$('#projection').textContent='追加后项目总预算 '+yuan(cents/100)+'，预算控制按实际费用执行。';return}
    $('#projection').textContent=`追加后${p?'项目总预算':'当月上限'} ${yuan(cents/100)}，${delta>0?'预计可用 '+yuan(cents/100-b.spend):'仍处于暂停状态，再增加 '+yuan((1-delta)/100)+' 可恢复使用。'}`;
   };f.oninput();return;
 }
 case 'approve_extra':case 'reject_extra':{
   const a=D.topups.find(i=>i.id===r),yes=act==='approve_extra',b=D.balances[a.project];
   return dialog(yes?'同意追加预算':'拒绝追加预算',`<p>${esc(a.title)} · ${esc(a.name)} 申请追加 ${yuan(a.amount)}</p><p>${esc(a.reason)}</p>`+
    (yes?`<div class="note">追加后项目总预算 ${yuan(b.cap+a.amount)}。${b.limited?'预算控制按实际费用执行。':b.cap+a.amount<=b.spend?'审批后仍需继续追加才能恢复。':''}</div>`:'')+field('审批意见（可选）','note','','maxlength="240"'),
    d=>change({action:'review_extra',id:r,approve:yes,note:d.note||''}),yes?'同意并追加':'拒绝',!yes);
 }
 case 'approve':case 'reject':{
  const person=D.pending.find(a=>a.id===r),yes=act==='approve';
  return dialog(yes?'审批默认 Key':'拒绝申请',`<p>${esc(person.name)} · ${person.is_reissue?'补发默认 Key':'创建默认 Key'}</p>`+(yes?'':field('拒绝理由（可选）','reason','','maxlength="500"')),
   d=>api('admin/requests/'+id,{action:act,reason:d.reason||''}),yes?'通过申请':'拒绝申请',!yes);
 }
 case 'request':return dialog('申请默认 Key','<p>审批结果可以在「我的 Key」中查看。</p>',()=>api('request',{}),'提交申请');
 case 'create':case 'switch':{
  const k=D.keys.find(k=>k.id===r),creation=act==='create',list=groups(D.allowed).filter(g=>g.id!==k?.group_id);
  if(!list.length)return tell('没有其他可选分组。');
  dialog(creation?'新建子 Key':'切换分组 · '+k.label,
    select('目标分组','group',list.map(g=>[g.id,g.label]),list[0].id)+'<div id="groupNote" class="note"></div>'+
    `<small>${creation?'按员工姓名和分组自动命名，无法用于登录。':'切换后 Key 的名称和内容保持不变。'}</small>`,
    d=>own({group:Number(d.group)}),creation?'创建':'确认切换');
  const sel=$('[name=group]',modal);
  sel.onchange=()=>$('#groupNote').textContent=list.find(g=>g.id===Number(sel.value)).description||'沿用 Sub2 分组设置';sel.onchange();return;
 }
 case 'delete':return dialog('删除子 Key',`<p>确认删除「${esc(D.keys.find(k=>k.id===r).label)}」？使用它的调用将停止，已产生的用量仍会保留。</p>`,()=>own(),'确认删除',true);
 case 'password':
  return dialog('修改密码',field('当前密码','current_password','','type="password" autocomplete="current-password" required')+
   field('新密码（至少 10 位）','new_password','','type="password" required minlength="10" maxlength="128" autocomplete="new-password"')+
   field('确认新密码','again','','type="password" required autocomplete="new-password"'),d=>{
    if(d.again!==d.new_password)throw Error('两次输入的新密码不一致。');
    return api('password',{current_password:d.current_password,new_password:d.new_password},'PATCH');
   });
 }
}

document.addEventListener('input',evt=>{
 if(!evt.target.matches('.search'))return;
 const text=evt.target.value.trim().toLowerCase();
 all('tbody tr,.checkList label',evt.target.closest('dialog,.panel')).forEach(r=>r.hidden=!r.textContent.toLowerCase().includes(text));
});
document.addEventListener('click',async evt=>{
 const anchor=evt.target.closest('[data-nav]');
 if(anchor&&evt.button===0&&!evt.ctrlKey&&!evt.metaKey&&!evt.shiftKey){
  evt.preventDefault();go(anchor.href);return;
 }
 const b=evt.target.closest('[data-act]');if(!b||busy)return;
 const {act,id}=b.dataset;
 try{
  if(act==='menu')return $('.layout').classList.toggle('open');
  if(act==='login'||act==='register')return loginPage(act==='register');
  if(act==='close')return modal.close();
  if(act==='refresh'){if(window.portalTools?.refresh())return;return await update(true)}
  if(act==='logout'){await api('session',undefined,'DELETE');logoutLocal();return}
  if(act==='copy'||act==='url'){
   const val=act==='url'?D.config.api_base:(await api('own',{action:'copy',id:Number(id)})).value;
   await navigator.clipboard.writeText(val);tell('已复制到剪贴板');return;
  }
  if(act==='modelProject')return go(url('model-access')+'?project='+encodeURIComponent(id));
  if(act==='retro')return go(url('retro')+'?project='+id);
  openAction(act,id);
 }catch(e){fail(e)}
});
window.addEventListener('popstate',()=>{if(D){generation++;modal.close();draw()}});
modal.addEventListener('cancel',e=>{if(busy)e.preventDefault()});
update(true).catch(e=>{loginPage();if(e.code!==401)fail(e)});
