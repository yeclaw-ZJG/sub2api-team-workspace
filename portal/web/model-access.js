'use strict';
(() => {
 const title=id=>id.replace(/^gpt-/,'GPT-').replace(/-astra$/,' Astra');
 const chips=ids=>ids.map(id=>tag(title(id),'blue')).join(' ')||'—';
 const edit=target=>button('设置授权','astraGrant',target,'soft');
 let resume=null;

 function settings(view,subject){
  const {models,defaults,revision,stamp}=view;
  const company=!subject, personal=subject?.target.startsWith('person:');
  const selected=company?models.filter(m=>defaults[m]):subject.grants;
  const heading=company?'公司默认值':subject.name+(personal?' · 个人授权':' · 项目授权');
  const intro=company?'勾选后全员可用。取消勾选后，仅保留个人和项目授权，未归属员工的 Key 也将无法使用该模型。':
   personal?'勾选后，员工退出项目仍可使用。取消个人授权不影响公司或项目已开放的模型。':
   '成员加入时自动获得项目授权，退出时收回。个人授权不受影响。';
  const options=models.map(m=>{
   const inherited=personal&&subject.inherited.includes(m);
   const info=[defaults[m]?'公司已开放':'',inherited?'项目已授权':''].filter(Boolean).join('，');
   return [m,title(m),company?'':info||(selected.includes(m)?'已单独授权':'需单独授权')];
  });
  dialog(heading,'<p>'+intro+'</p>'+checkList(options,selected,'models'),async (_,form)=>{
   const grants=form.getAll('models');
   const body=company?{revision,stamp,defaults:Object.fromEntries(models.map(m=>[m,grants.includes(m)]))}:
    {revision,stamp,target:subject.target,grants};
   const result=await api(company?'model-access/defaults':'model-access/save',body);
   resume={user:D.me.name,filters:all('#content .astra-list .search').map(i=>i.value),y:window.scrollY};
   return result;
  });
  if(company){
   const sync=()=>all('.checkList input',modal).forEach(el=>{
    $('small',el.parentElement).textContent=el.checked?'全员可用':'仅授权可用';
   });
   $('.checkList',modal).addEventListener('change',sync);
   sync();
  }
 }

 function build(root,view){
  const {models,defaults,people,projects}=view;
  const byId=new Map(projects.map(p=>[p.id,p]));
  const status=models.map(m=>tag(title(m)+' · '+(defaults[m]?'全员可用':'仅授权可用'),defaults[m]?'ok':'blue')).join(' ');
  const noMatch='<div class="empty astra-none" role="status" hidden>没有匹配的结果</div>';
  root.innerHTML=box(head('公司默认值','仅管理 Astra 模型。可先给项目或个人授权，再取消全员开放。',button('设置默认值','astraDefaults','','soft'))+
    '<div class="actions astra-defaults">'+status+'</div>')+
   box(head('项目授权','新成员自动继承，退组后收回项目提供的权限。',search('搜索项目'))+
    table(['项目','已授权模型','操作'],projects.map(p=>[esc(p.name),chips(p.grants),edit(p.target)]),'暂无可授权的项目')+noMatch,'astra-list')+
   box(head('个人授权','个人授权在退组后保留。下表仅列出额外授权。',search())+
    table(['员工','个人授权','项目授权','操作'],people.map(e=>[
     caption(e.name,byId.get(e.project)?.name||(e.assigned?'已入组':'未入组')),
     chips(e.grants),chips(e.inherited),edit(e.target)
    ]),'暂无可授权的员工')+noMatch,'astra-list');
  root.addEventListener('click',event=>{
   const b=event.target.closest('[data-act="astraDefaults"],[data-act="astraGrant"]');
   if(!b)return;
   event.stopPropagation();
   if(busy||modal.open)return;
   if(b.dataset.act==='astraDefaults')return settings(view,null);
   const subject=[...projects,...people].find(item=>item.target===b.dataset.id);
   if(subject)settings(view,subject);
  });
  const previous=resume?.user===D.me.name?resume:null;resume=null;
  all('.astra-list .search',root).forEach((input,i)=>{
   const panel=input.closest('.panel'),rows=all('tbody tr',panel),notice=$('.astra-none',panel);
   input.addEventListener('input',e=>{
    e.stopPropagation();
    const q=input.value.trim().toLowerCase();
    rows.forEach(row=>row.hidden=!row.cells[0].textContent.toLowerCase().includes(q));
    notice.hidden=!q||!rows.length||rows.some(row=>!row.hidden);
   });
   if(previous?.filters[i]){
    input.value=previous.filters[i];
    input.dispatchEvent(new Event('input'));
   }
  });
  if(previous)window.scrollTo(0,previous.y);
  const id=new URLSearchParams(location.search).get('project');
  if(id){
   history.replaceState(null,'',url('model-access'));
   const p=byId.get(id);
   if(p)settings(view,p);
   else tell('该项目已归档或无权管理。',true);
  }
 }

 window.renderModelAccess=async root=>{
  if(!D?.me.admin&&!D?.me.leader)return;
  root.innerHTML=box(empty('正在读取模型授权…'));
  try{
   const view=await api('model-access');
   if(root.isConnected)build(root,view);
  }catch(e){
   if(!root.isConnected)return;
   resume=null;
   root.innerHTML=box(empty(e.code===403?'无权管理模型权限。':'读取授权失败，请刷新重试。'));
   fail(e);
  }
 };
})();
