'use strict';
// The toolbar never sees the API secrets. The frame reads only current Key IDs and model.
window.portalTools=(()=>{
 let active=null;
 function reset(){
  if(!active)return;
  clearTimeout(active.timer);
  active.catalog?.abort();
  active.cancel.abort();
  active=null;
 }
 window.teamToolSelection=()=>active?.root.isConnected?{text:active.text,image:active.image,model:active.model}:null;
 const save=(s,field,value)=>{
  try{localStorage.setItem('team.tools.'+s.owner+'.'+field,String(value))}catch{}
 };
 const read=(id,field)=>{
  try{return localStorage.getItem('team.tools.'+id+'.'+field)||''}catch{return ''}
 };
 function publish(s){
  if(active===s&&s.frame.isConnected)s.frame.contentWindow?.postMessage({type:'team-model',model:s.model},location.origin);
 }
 function live(s){return active===s&&s.root.isConnected}
 async function usage(s,refreshModels=false){
  if(!live(s))return;
  clearTimeout(s.timer);
  if(!document.hidden&&!s.running){
   s.running=true;
   try{
    const data=await api('tool-usage',undefined,'GET',s.cancel.signal);
    if(!live(s))return;
    if(data.owner!==s.owner){logoutLocal();return}
    const changed=syncKeys(s,data.keys);
    if(changed||refreshModels||s.needsRefresh){s.needsRefresh=false;loadModels(s)}
    const result=data[s.tool],cost=+result.cost;
    s.amount.textContent=cost>0&&cost<0.01?'< ¥0.01':yuan(cost);
    s.amount.title=cost.toFixed(6)+' 元';
    s.detail.textContent=num(result.calls)+' 次调用'+(result.missing?' · '+result.missing+' 笔待计价':'');
    s.detail.title='本月本人在此页面的全部 Key 合计';
    const sync=$('header .sync');
    if(sync&&data.refreshed){
     const stale=Date.now()-Date.parse(data.refreshed)>90000;
     sync.textContent=stale?'账单同步延迟':'更新于 '+when(data.refreshed).slice(11);
     sync.classList.toggle('stale',stale);
    }
   }catch(e){
    if(!live(s))return;
    if(e.code===401)return logoutLocal();
    s.detail.textContent='费用更新延迟';
   }finally{s.running=false}
  }else if(refreshModels)s.needsRefresh=true;
  if(live(s))s.timer=setTimeout(()=>usage(s),15000);
 }
 async function loadModels(s){
  if(!live(s)||s.tool!=='chat')return;
  const list=$('#model',s.root),hint=$('.toolWarning',s.root),refresh=$('#reloadModels',s.root);
  const key=s.text;
  const previous=s.model;
  s.catalog?.abort();
  s.model='';publish(s);
  list.disabled=true;refresh.disabled=true;
  if(!key){list.replaceChildren(new Option('请选择对话 Key',''));return}
  const task=s.catalog=new AbortController();
  list.replaceChildren(new Option('读取分组模型中…',''));hint.hidden=true;
  try{
   const res=await api('models',{id:key},'POST',task.signal);
   if(!live(s)||s.catalog!==task||s.text!==key)return;
   const items=res.models;
   if(!items.length)throw Error('此分组暂无可用对话模型，试试切换 Key。');
   list.replaceChildren(...items.map(v=>new Option(v,v)));
   const pref=read(s.owner,'model.'+key+'.'+res.group);
   const best=items.includes(pref)?pref:items.includes(previous)?previous:items[0];
   s.group=res.group;
   list.value=s.model=best;
   list.disabled=false;
   list.title=items.length+' 个对话模型';
   publish(s);
  }catch(e){
   if(!live(s)||task.signal.aborted)return;
   if(e.code===401)return logoutLocal();
   list.replaceChildren(new Option('暂无可选模型',''));
   hint.hidden=false;hint.textContent=e.message;
  }finally{
   if(s.catalog===task)refresh.disabled=false;
  }
 }
 function keyLabel(k){
  return k.group_name&&!k.label.endsWith('-'+k.group_name)?k.label+' · '+k.group_name:k.label;
 }
 function controls(s,keys,kind,title){
  const previous=Number(read(s.owner,kind));
  s[kind]=keys.find(k=>k.id===previous)?.id||keys[0]?.id||0;
  if(!s[kind])return '<label>'+esc(title)+'<select name="'+kind+'" disabled><option value="">尚无可用 Key</option></select></label>';
  return select(title,kind,keys.map(k=>[k.id,keyLabel(k)]),s[kind]);
 }
 function syncKeys(s,rows){
  const keys=rows.filter(v=>v.status==='active'),signature=JSON.stringify(keys);
  if(signature===s.signature)return false;
  s.signature=signature;
  D.keys=rows;
  for(const kind of ['image','text']){
   const items=keys.filter(v=>(v.group_id===D.config.image_group)===(kind==='image'));
   const el=$('select[name='+kind+']',s.root);
   const choice=items.find(v=>v.id===s[kind])||items.find(v=>v.id===Number(read(s.owner,kind)))||items[0];
   el.disabled=!choice;
   el.replaceChildren(...(choice?items.map(k=>new Option(keyLabel(k),k.id)):[new Option('尚无可用 Key','')]));
   s[kind]=choice?.id||0;
   el.value=choice?String(choice.id):'';
  }
  const notice=$('.toolNotice',s.root);
  notice.hidden=!!(s.tool==='studio'?s.image:s.text);
  $('span',notice).textContent=!keys.length?'当前 Key 不可用，请检查额度和启用状态。':s.tool==='studio'?'生图和改图需要生图分组的 Key。':'对话需要可用的文字分组 Key。';
  return true;
 }
 function render(root,tool,d){
  reset();
  const studio=tool==='studio',owner=d.me.root,keys=d.keys.filter(v=>v.status==='active');
  const text=keys.filter(v=>v.group_id!==D.config.image_group),images=keys.filter(v=>v.group_id===D.config.image_group);
  if(studio&&!d.config.image_group){
   root.innerHTML=box(head('尚未配置生图分组','请联系管理员在部署配置中指定生图分组。'));return;
  }
  if(!owner||!d.keys.length){
   root.innerHTML=box(head('需要有效的默认 Key','请先在「我的 Key」查看账号状态。',link('我的 Key','keys','btn primary')));return;
  }
  const s=active={root,owner,tool,text:0,image:0,model:'',signature:JSON.stringify(keys),cancel:new AbortController()};
  const textBox=controls(s,text,'text',studio?'提示词优化 Key':'对话 Key');
  const imageBox=controls(s,images,'image',studio?'生图与改图 Key':'生图 Key');
  const modelBox='<div class="toolChoices"><label>对话模型<select name="model" id="model" disabled><option value="">'+(s.text?'读取分组模型中…':'请选择对话 Key')+'</option></select></label><button type="button" class="btn lite" id="reloadModels" title="刷新模型列表" aria-label="刷新模型列表" '+(!s.text?'disabled':'')+'>'+icon('refresh')+'</button></div>';
  const need=(studio?!s.image:!s.text);
  const notice=!need?'':!keys.length?'当前 Key 不可用，请检查额度和启用状态。':studio?'生图和改图需要生图分组的 Key。':'对话需要可用的文字分组 Key。';
  const amountLabel=studio?'生图工作室':'AI 对话';
  root.classList.add('toolWorkspace');
  root.innerHTML='<div class="toolShell"><div class="toolControls '+(studio?'studioControls':'')+'">'+
    (studio?imageBox+textBox:textBox+modelBox+imageBox)+
    '<div class="toolSpend" aria-label="本人本月本页消费"><span>本月本页消费</span><strong>—</strong><small>同步中…</small></div>'+
    '<button class="btn lite toolExpand" type="button" aria-label="展开工作区" title="展开工作区" aria-pressed="false"><svg class="icon" viewBox="0 0 24 24"><path d="M3 9V3H9 M15 3H21V9 M21 15V21H15 M3 15V21H9"/></svg></button>'+
    '</div><div class="toolWarning" role="status" hidden></div>'+
    '<div class="toolNotice" '+(notice?'':'hidden')+'><span>'+esc(notice)+'</span>'+link('管理 Key','keys','btn soft')+'</div>'+
    '</div><div class="toolViewport"><iframe title="'+amountLabel+'" allow="clipboard-read; clipboard-write; microphone; fullscreen" referrerpolicy="no-referrer"></iframe></div>';
  s.frame=$('iframe',root);
  s.amount=$('.toolSpend strong',root);s.detail=$('.toolSpend small',root);
  for(const kind of ['text','image']){
   const el=$('select[name='+kind+']',root);
   if(el)el.onchange=()=>{s[kind]=Number(el.value);save(s,kind,s[kind]);if(kind==='text')loadModels(s)};
  }
  if(!studio){
   const list=$('#model',root);
   list.onchange=()=>{s.model=list.value;save(s,'model.'+s.text+'.'+s.group,s.model);publish(s)};
   $('#reloadModels',root).onclick=()=>usage(s,true);
  }
  const expand=$('.toolExpand',root);
  function size(open){
   root.classList.toggle('expanded',open);
   expand.setAttribute('aria-pressed',String(open));
   expand.title=open?'退出展开':'展开工作区';expand.setAttribute('aria-label',expand.title);
  }
  expand.onclick=()=>size(!root.classList.contains('expanded'));
  const key=e=>{if(e.key==='Escape')size(false)};
  document.addEventListener('keydown',key,{signal:s.cancel.signal});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&live(s))usage(s)},{signal:s.cancel.signal});
  s.frame.onload=()=>{
   if(!live(s))return;
   publish(s);
   try{s.frame.contentDocument.addEventListener('keydown',key,{signal:s.cancel.signal})}catch{}
  };
  const share=new URLSearchParams(location.search).get('share');
  s.frame.src=base+'embed/'+tool+'/'+(!studio&&/^[A-Za-z0-9_-]{43}$/.test(share||'')?'share/'+share:'');
  usage(s);
  loadModels(s);
 }
 function refresh(){
  if(active&&live(active)){usage(active,true);return true}
  return false;
 }
 return {render,reset,refresh};
})();
