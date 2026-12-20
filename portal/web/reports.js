'use strict';
window.showStatement=async function(root){
 const multi=D.me.company||D.projects.some(p=>p.can_review),meId=D.me.root;
 const desc=D.me.admin?'仅统计本工作台签发的 Key，包含本人的用量。':D.me.company?'公司费用，仅统计你有权查看的记录。':multi?'限本人和你负责的项目，按实际在组时间归集。':'仅本人名下默认 Key 和子 Key 的费用。';
 const day=86400000,iso=ts=>new Date(ts).toISOString().slice(0,10);
 const today=D.config.server_time.slice(0,10),first=D.config.first_day,now=Date.parse(today);
 const month=D.config.month,last=iso(Date.parse(month)-day),yesterday=iso(now-day);
 const ranges=[['今天',today,today],['本周',iso(now-((new Date(now).getUTCDay()+6)%7)*day),today],
   ['本月',month,today],['本月至昨天',month,yesterday],['上月',last.slice(0,8)+'01',last]].filter(r=>r[2]>=first&&r[2]>=r[1]);
 const saved=history.state?.statement||{},initial=ranges.find(r=>r[0]===saved.range);
 const clamp=v=>v<first?first:v<=today?v:today;
 const start=clamp(initial?.[1]||saved.start||month),end=clamp(initial?.[2]||saved.end||today);
 const dateInput=(label,k,v)=>field(label,k,v,'type="date" min="'+first+'" max="'+today+'" required');
 root.innerHTML=box(head(multi?'费用查询':'我的费用明细',desc+' 按北京时间统计。','<button id="statement-export" type="button" class="btn primary" disabled>导出 CSV</button>')+
   '<form id="period"><div class="actions presets">'+ranges.map(([title],i)=>'<button class="btn" type="button" data-range="'+i+'">'+title+'</button>').join('')+'</div>'+
   '<div class="filtersRow">'+dateInput('开始日期','start',start)+dateInput('结束日期','end',end)+'<button class="btn soft" type="submit">查询</button></div>'+
   '<div id="scopes" class="filtersRow"></div><div class="feedback" role="alert"></div></form>')+
   '<div id="statement-results" aria-live="polite"></div>';
 const f=$('#period',root),x=f.elements.start,y=f.elements.end,scope=$('#scopes',root),output=$('#statement-results',root),exportBtn=$('#statement-export',root);
 let current=0,range=saved.range??'本月',filters={...saved},report,filtered=[];
 const owner=r=>r.project||(r.shared?'shared':'personal');
 const meaning=r=>r.project_name||(r.shared?'公共与未归属':'个人额度');
 const groupBy=(rows,key)=>{
  const grouped=new Map();
  for(const r of rows){
   const k=key(r);
   if(!grouped.has(k))grouped.set(k,{...r,cost:0,tokens:0,calls:0,missing:0,days:new Set()});
   const a=grouped.get(k);
   a.cost+=Number(r.cost);a.tokens+=r.tokens;a.calls+=r.calls;a.missing+=r.missing;
   a.days.add(r.day);
  }
  return [...grouped.values()];
 };
 function download(){
  if(!filtered.length)return;
  const q=v=>{
   const a=String(v);
   return '"'+(/^[\s\u0000-\u001f]*[=+@＝＋－＠-]/.test(a)?"'":'')+a.replace(/"/g,'""')+'"';
  };
  const lines=[['日期（北京时间）','员工或来源','费用归属','模型','人民币费用（元）','Token','请求次数','待计价请求','历史归属含估算']];
  for(const r of filtered)lines.push([r.day,r.name,meaning(r),r.model,r.cost,r.tokens,r.calls,r.missing,r.estimated?'是':'否']);
  const file=new Blob(['\ufeff',lines.map(l=>l.map(q).join(',')).join('\r\n')+'\r\n'],{type:'text/csv;charset=utf-8'});
  const a=document.createElement('a');a.href=URL.createObjectURL(file);
  a.download='企业费用明细_'+report.start+'_'+report.end+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
 }
 exportBtn.onclick=download;
 function ranking(){
  const by=filters.by,employee=filters.employee;
  const byModel=!multi||employee,groups=multi&&!employee&&!by&&filters.sort!=='staff';
  const ranked=groupBy(filtered,r=>byModel?r.model:groups&&r.project?'p'+r.project:'r'+r.root).sort((a,b)=>b.cost-a.cost);
  for(const item of ranked){
   item.dest=byModel?'':groups&&item.project?'scope':'staff';
   item.identity=item.dest==='scope'?item.project:item.root;
   item.title=byModel?item.model:item.dest==='scope'?item.project_name:item.name;
  }
  const title=byModel?'模型费用明细':groups?'费用排行榜':by?'项目与成员费用':'员工费用排行';
  const desc=byModel?'按模型费用从高到低排列。':groups?'项目汇总在组费用。未入组时的消费单列到个人。':'选择一位成员可查看各模型费用。';
  const n=Math.round((Date.parse(report.end)-Date.parse(report.start))/day)+1;
  const totalCost=total(ranked,'cost');
  const opts=!multi?'':employee||by?'<button class="btn soft" data-back="true">返回上一级</button>':
   '<div class="actions"><button class="btn '+(groups?'soft':'')+'" data-breakdown="project">按项目汇总</button><button class="btn '+(!groups?'soft':'')+'" data-breakdown="staff">按员工汇总</button></div>';
  return box(head(title,desc,opts)+'<div id="cost-ranks">'+ranked.map((a,i)=>{
   const ratio=totalCost?a.cost/totalCost:0;
   const text='<span class="rank-index">'+(i+1)+'</span><span class="rank-title"><b>'+esc(a.title)+'</b>'+
    (byModel?'<small>'+tokens(a.tokens)+' Token · '+num(a.calls)+' 次</small>':'<small>'+(a.dest==='scope'?'项目':a.shared?'公共用量':'员工')+' · '+num(a.days.size)+' 天有调用</small>')+
    '</span><span class="rank-meter"><progress max="100" value="'+(ratio*100)+'"></progress><small>'+(ratio*100).toFixed(1)+'%</small></span>'+
    '<span class="rank-price"><b>'+yuan(a.cost)+'</b><small>日均 '+yuan(a.cost/n)+'</small></span>'+(byModel?'':icon('arrow'));
   return byModel?'<div class="rank-line">'+text+'</div>':'<button class="rank-line" data-dest="'+a.dest+'" data-value="'+esc(a.identity)+'">'+text+'</button>';
  }).join('')+(ranked.length?'':empty('所选范围没有费用记录'))+'</div>','rank-panel');
 }
 function wallet(){
  if(!D.me.admin||!report.wallet)return '';
  const w=report.wallet,minutes=w.minutes,remaining=minutes==null?'暂无估算':minutes<60?minutes+' 分钟':minutes<1440?Math.floor(minutes/60)+' 小时 '+minutes%60+' 分钟':Math.floor(minutes/1440)+' 天 '+Math.floor(minutes/60)%24+' 小时';
  return '<div class="wallet-strip"><div><small>上游钱包余额</small><b>'+yuan(w.balance)+'</b></div><div><small>近 1 小时消费</small><b>'+(w.hourly==null?'—':yuan(w.hourly))+'</b></div><div><small>预计可用时长</small><b>'+remaining+'</b></div><div><small>仅最高管理员可见</small><span>'+(w.stale?'同步延迟':'更新于 '+when(w.updated))+'</span></div></div>';
 }
 output.addEventListener('click',ev=>{
  const b=ev.target.closest('button');
  if(!b||!output.contains(b))return;
  if(b.dataset.breakdown){filters.sort=b.dataset.breakdown;drawRows();return}
  if(b.dataset.back){
   if(f.elements.staff.value)f.elements.staff.value='';
   else f.elements.scope.value='';
  }else if(b.dataset.dest){
   f.elements[b.dataset.dest].value=b.dataset.value;
  }else return;
  drawRows();
  $('.rank-panel',output).scrollIntoView({block:'nearest'});
 });

 function drawRows(){
  const {start,end,rows}=report,n=Math.round((Date.parse(end)-Date.parse(start))/day)+1;
  const by=f.elements.scope.value,employee=f.elements.staff?.value||'',skip=f.elements.exclude?.checked||false;
  filters={start,end,range,by,employee,skip,sort:filters.sort||'project'};
  history.replaceState({statement:filters},'',location.href);
  filtered=rows.filter(r=>(!by||owner(r)===by)&&(!employee||String(r.root)===employee)&&(!skip||r.root!==meId));
  const missing=total(filtered,'missing'),cost=total(filtered,'cost'),daily=groupBy(filtered,r=>r.day);
  exportBtn.disabled=!filtered.length;
  const aggregate=metrics(metric('所选费用',yuan(cost),start+' 至 '+end),metric('日均费用',yuan(cost/n),n+' 个自然日'+(end===today?' · 含今天':'，含零用量日')),
    metric('Token 总量',tokens(total(filtered,'tokens')),'含输入、输出和缓存'),metric('调用次数',num(total(filtered,'calls')),missing?num(missing)+' 笔待计价':'费用已全部计价'));
  const explain=(filtered.some(r=>r.estimated)?'<div class="note">原有项目在上线前的费用按导入名单估算，之后按实际加入和退出时间核算。</div>':'')+
    (missing?'<div class="alert">有 '+num(missing)+' 笔请求尚未计价。Token 和调用次数已计入，费用等待费率同步。</div>':'');
  output.innerHTML=aggregate+wallet()+explain+ranking()+
    box(head('每日用量','仅列出有请求的日期，导出时按员工、日期、模型和费用归属拆分。')+
    table(['日期','费用','Token','请求次数','待计价'],daily.map(r=>[r.day,yuan(r.cost),num(r.tokens),num(r.calls),num(r.missing)]),'所选范围没有用量记录'));
 }

 function controls(){
  const owners=new Map([['','全部归属'],['personal','个人额度']]);
  const staff=new Map([['','全部员工和来源']]);
  if(multi){
   if(D.me.company)owners.set('shared','公共与未归属');
   for(const p of D.projects)owners.set(p.id,p.name+(p.end_at?' · 已归档':''));
   if(D.me.admin)for(const e of D.staff)staff.set(String(e.root),e.name);
   if(meId)staff.set(String(meId),D.me.name);
  }
  for(const r of report.rows){
   if(!owners.has(owner(r)))owners.set(owner(r),meaning(r));
   if(multi&&!staff.has(String(r.root)))staff.set(String(r.root),r.name);
  }
  if(filters.by&&!owners.has(filters.by))owners.set(filters.by,'此前所选项目 · 暂无用量');
  if(multi&&filters.employee&&!staff.has(filters.employee))staff.set(filters.employee,'此前所选来源 · 暂无用量');
  scope.innerHTML=select('费用归属','scope',[...owners],filters.by||'')+
    (multi?select('员工或来源','staff',[...staff],filters.employee||'')+
      '<label class="exclude"><input type="checkbox" name="exclude" '+(filters.skip?'checked':'')+'>排除本人</label>':'');
  scope.onchange=e=>{
   if(multi){
    if(e.target===f.elements.staff&&e.target.value===String(meId))f.elements.exclude.checked=false;
    if(e.target===f.elements.exclude&&e.target.checked&&f.elements.staff.value===String(meId))f.elements.staff.value='';
   }
   drawRows();
  };
  drawRows();
 }
 const indicate=()=>all('[data-range]',f).forEach(b=>{
  const selected=ranges[b.dataset.range][0]===range;
  b.classList.toggle('soft',selected);b.setAttribute('aria-pressed',String(selected));
 });
 async function query(){
  const seq=++current;
  indicate();exportBtn.disabled=true;scope.replaceChildren();
  $('.feedback',f).textContent='';output.innerHTML=box(empty('正在汇总费用…'));
  try{
   const result=await api('statement?'+new URLSearchParams({start:x.value,end:y.value}));
   if(seq!==current||!output.isConnected)return;
   report=result;controls();
  }catch(error){
   if(seq!==current||!output.isConnected)return;
   output.replaceChildren();$('.feedback',f).textContent=error.message;if(error.code===401)fail(error);
  }
 }
 for(const control of [x,y])control.oninput=()=>{
   ++current;range='';indicate();exportBtn.disabled=true;scope.replaceChildren();output.innerHTML=box(empty('点击「查询」查看新日期范围的费用。'));
   $('.feedback',f).textContent='';
 };
 f.onsubmit=e=>{e.preventDefault();query()};
 for(const b of all('[data-range]',f))b.onclick=()=>{
   const [title,from,to]=ranges[b.dataset.range];range=title;x.value=from<first?first:from;y.value=to;query();
 };
 await query();
};
