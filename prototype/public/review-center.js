'use strict';

window.reviewCenter = async function reviewCenter(root,desk,space,reload) {
  const api = (action, fields={}) => window.API.post('/api/writing/center',{action,...fields});
  const state = await api('list');
  const el = (parent,tag,text='') => {
    const node = document.createElement(tag);
    node.textContent=text;
    parent.append(node);
    return node;
  };
  const field = (parent,label,type='text') => {
    const input=el(parent,'input');
    input.type=type;
    input.className='input';
    input.placeholder=label;
    input.setAttribute('aria-label',label);
    return input;
  };
  const click = (parent,label,fn) => {
    const btn=el(parent,'button',label);
    btn.className='btn ghost small';
    btn.onclick=async()=>{
      btn.disabled=true;
      try { await fn(); } catch (error) { window.UI.toast(error.message,'error'); }
      finally { btn.disabled=false; }
    };
    return btn;
  };
  const section = label => {
    const box=el(root,'details');
    el(box,'summary',label);
    return box;
  };
  const board=section('部门风险统计');
  board.open=true;
  const from=field(board,'开始日期','date');
  const to=field(board,'结束日期','date');
  const chart=el(board,'div');
  let report=state;
  function draw(stats) {
    chart.replaceChildren();
    for(const item of stats){
      const line=el(chart,'p',item.name+' · '+item.count+' 次 · 待处理 '+item.pending+' / '+item.total+' ');
      const bar=el(line,'progress');
      bar.max=Math.max(1,item.total);
      bar.value=item.pending;
    }
    if(!stats.length) chart.textContent='该范围暂无记录';
    const trend=el(chart,'div');
    trend.style.cssText='display:flex;align-items:end;height:110px;overflow:auto;gap:4px';
    const max=Math.max(1,...report.days.map(day=>day.total));
    for(const day of report.days){
      const cell=el(trend,'span',day.date.slice(5));
      cell.style.cssText='min-width:48px;text-align:center;border-top:solid';
      cell.style.borderTopWidth=Math.max(2,day.total*80/max)+'px';
      cell.style.borderTopColor=day.pending>day.total/2?'#c55e36':day.pending?'#ca9b32':'#168876';
      cell.title=day.date+' · 待处理 '+day.pending+' / '+day.total;
    }
    el(chart,'small','柱高为意见总数，绿色为无待处理，黄色为待处理不超过一半，橙色为超过一半。');
    el(chart,'h3','部门待处理风险热力图');
    const grid=el(chart,'div');
    grid.className='review-heat';
    const table=el(grid,'table');
    const head=el(table,'tr');
    el(head,'th','部门');
    const dates=report.days.map(day=>day.date).sort().slice(-30);
    for(const day of dates)el(head,'th',day.slice(5));
    const matrix=new Map(report.heat.map(cell=>[JSON.stringify([cell.name,cell.date]),cell]));
    for(const department of stats){
      const row=el(table,'tr');
      el(row,'th',department.name);
      for(const day of dates){
        const point=matrix.get(JSON.stringify([department.name,day]));
        const cell=el(row,'td',point?String(point.pending):'—');
        if(!point)continue;
        const ratio=point.pending/Math.max(1,point.total);
        cell.style.backgroundColor=ratio>0.5?'#ffd1c9':ratio>0?'#ffe9bc':'#c9eee0';
        cell.style.color='#182129';
        cell.title=day+' · '+department.name+' · 待处理 '+point.pending+' / '+point.total;
      }
    }
    el(chart,'small','最近 30 个有记录的日期 · 数字为待处理意见数，颜色按占比显示。');
    el(chart,'h3','整改趋势');
    if(!report.closures.length)el(chart,'p','当前范围内暂无整改记录');
    for(const point of report.closures){
      const line=el(chart,'p',point.date+' · 分派 '+point.assigned+' · 关闭 '+point.closed+' ');
      const bar=el(line,'progress');
      bar.max=Math.max(1,...report.closures.map(item=>Math.max(item.closed,item.assigned)));
      bar.value=point.closed;
    }
    click(chart,'打印或保存统计 PDF',()=>window.print());
    click(chart,'导出统计报告',()=>{
      const link=document.createElement('a');
      link.download='审查统计.json';
      link.href=URL.createObjectURL(new Blob([JSON.stringify({stats,days:report.days,heat:report.heat,closures:report.closures},null,2)],{type:'application/json'}));
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),5000);
    });
  }
  draw(state.stats);
  click(board,'筛选',async()=>{report=await api('list',{from:from.value,to:to.value});draw(report.stats);});
  const knowledge=section('制度条款检索');
  const query=field(knowledge,'输入业务描述或条款关键词');
  const category=el(knowledge,'select');
  for(const value of ['','企业制度','法规','业务模板'])category.add(new Option(value || '全部分类',value));
  const hits=el(knowledge,'div');
  click(knowledge,'查找条款',async()=>{
    const response=await api('search',{query:query.value,category:category.value});
    hits.replaceChildren();
    for(const item of response.hits)el(hits,'p',item.title+' v'+item.revision+' · 第 '+item.line+' 行第 '+(item.offset+1)+' 列 · '+
      (item.semantic?'向量匹配':'词语匹配')+' · 有效至 '+item.expires+' · '+item.quote);
    if(!response.hits.length)hits.textContent='未找到匹配的生效条款';
  });
  const skills=section('共享技能与报告模板');
  const selector=el(skills,'select');
  selector.add(new Option('默认模板',''));
  state.skills.forEach((s,i)=>selector.add(new Option(s.name+' v'+s.version,String(i))));
  const description=el(skills,'p');
  selector.onchange=()=>{
    const s=state.skills[selector.value];
    description.textContent=s ? s.phrase+' → '+s.advice+' · '+s.template : '';
  };
  if(state.admin){
    const name=field(skills,'技能名称');
    const phrase=field(skills,'命中文本');
    const advice=field(skills,'复核建议');
    const template=field(skills,'报告标题与企业声明');
    click(skills,'发布技能版本',async()=>{
      const prev=state.skills.find(s=>s.name===name.value.trim());
      await api('publish',{name:name.value,phrase:phrase.value,advice:advice.value,template:template.value,version:prev?.version || 0});
      await reload();
    });
  }
  const queue=section('批量审查 · 本地规则');
  const choices=[];
  for(const draft of space.drafts.filter(d=>d.body && !d.trash && !d.archived)){
    const label=el(queue,'label');
    const box=field(label,draft.title || '未命名','checkbox');
    label.append(draft.title || '未命名');
    choices.push({box,draft});
  }
  const progress=el(queue,'progress');
  progress.value=0;
  const log=el(queue,'div');
  let timer;
  async function refreshQueue(){
    clearTimeout(timer);
    if(!root.isConnected || !log.isConnected)return;
    const {jobs}=await api('queue');
    if(!root.isConnected || !log.isConnected)return;
    log.replaceChildren();
    progress.max=Math.max(1,jobs.length);
    const active=jobs.filter(j=>['排队','重试'].includes(j.state));
    progress.value=jobs.length-active.length;
    for(const job of jobs){
      const row=el(log,'details');
      const title=job.version===space.version ? space.drafts[job.position]?.title : '';
      el(row,'summary',(title || '任务 '+job.id)+' · v'+job.version+' · '+job.state);
      const control=(label,action)=>click(row,label,async()=>{
        await api(action,{id:job.id});
        await refreshQueue();
      });
      if(['排队','重试'].includes(job.state))control('暂停','pause');
      if(['暂停','失败'].includes(job.state))control('恢复','resume');
      if(['排队','重试','暂停','失败'].includes(job.state))control('取消任务','cancel');
      if(job.result)el(row,'pre',job.result);
    }
    if(active.length)timer=setTimeout(()=>refreshQueue().catch(err=>{log.textContent=err.message;}),1200);
  }
  click(queue,'开始批量审查',async()=>{
    const items=choices.filter(c=>c.box.checked).map(c=>space.drafts.indexOf(c.draft));
    if(!items.length || items.length>100)throw new Error('请选择 1 至 100 份草稿');
    await api('enqueue',{version:space.version,items});
    await refreshQueue();
  });
  await refreshQueue();
  const tasks=section('整改与复核 · '+state.tasks.filter(t=>t.state!=='已关闭').length+' 项待办');
  const action = (parent,label,kind,task) => click(parent,label,async()=>{
    const note=window.prompt('填写处理意见，操作将记录当前登录人和时间');
    if(!note)return;
    await api(kind,{id:task.check_id,task:task.id,note});
    await reload();
  });
  for(const task of state.tasks){
    const line=el(tasks,'p',task.label+' · '+task.assignee+' · '+task.due+' · '+task.state+' · '+task.note);
    if(task.alert){
      tasks.open=true;
      el(line,'strong',' · '+task.alert);
    }
    const files=el(line,'span');
    function showFiles(items){
      files.replaceChildren();
      for(const file of items)click(files,file.name,async()=>{
        const result=await api('download',{task:task.id,file:file.id});
        const link=document.createElement('a');
        link.href=URL.createObjectURL(new Blob([Uint8Array.from(atob(result.content),char=>char.charCodeAt(0))]));
        link.download=file.name;
        link.click();
        setTimeout(()=>URL.revokeObjectURL(link.href),5000);
      });
    }
    click(line,'查看附件',async()=>showFiles((await api('files',{task:task.id})).files));
    if(task.state==='已关闭')continue;
    const upload=field(line,'整改附件','file');
    upload.accept='.pdf,.txt,.docx,.jpg,.jpeg,.png';
    click(line,'上传附件',async()=>{
      const file=upload.files[0];
      if(!file || file.size>524288)throw new Error('请选取 512 KB 内的附件');
      const bytes=new Uint8Array(await file.arrayBuffer());
      let raw='';
      for(const byte of bytes)raw+=String.fromCharCode(byte);
      showFiles((await api('attach',{name:file.name,task:task.id,content:btoa(raw)})).files);
    });
    if(task.assignee===state.actor && task.state==='待整改')action(line,'提交整改','submit',task);
    if(state.admin || task.owner===state.actor){
      action(line,'催办','remind',task);
      if(task.state==='待复核'){
        action(line,'退回','return',task);
        if(task.assignee!==state.actor)action(line,'复核签字并关闭','close',task);
      }
    }
  }
  const trace=section('业务时间线与签章');
  for(const record of desk.history.filter(h=>h.findings)){
    const line=el(trace,'details');
    el(line,'summary',record.created.slice(0,10)+' · '+record.id.slice(0,8)+' · '+record.actor);
    const events=el(line,'div');
    click(line,'查看时间线',async()=>{
      const result=await api('timeline',{id:record.id});
      events.textContent='业务编号 '+result.series;
      for(const event of result.events)el(events,'p',event.created+' · '+event.actor+' · '+event.action+' · '+event.note);
    });
    if(state.admin)click(line,'下载签章报告 JSON',async()=>{
      const skill=state.skills[selector.value];
      const result=await api('seal',{id:record.id,name:skill?.name,version:skill?.version});
      const link=document.createElement('a');
      link.href=URL.createObjectURL(new Blob([JSON.stringify(result)],{type:'application/json'}));
      link.download='签章报告-'+record.id+'.json';
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),5000);
    });
    for(const finding of record.findings){
      const group=el(line,'p',finding.label+' ');
      const person=el(group,'select');
      for(const name of state.users)person.add(new Option(name,name));
      const due=field(group,'整改截止日期','date');
      click(group,'分派整改',async()=>{
        const note=window.prompt('整改要求');
        if(!note)return;
        await api('assign',{id:record.id,key:finding.key,assignee:person.value,due:due.value,note});
        await reload();
      });
    }
  }
};
