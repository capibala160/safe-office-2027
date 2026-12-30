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
    if (window.OfficeUI) window.OfficeUI.dashboard(el(chart,'div'),report);
    else drawBasic(stats);
    addExports(stats);
  }
  function drawBasic(stats) {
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
  }
  function addExports(stats) {
    click(chart,'打印或保存统计 PDF',()=>window.print());
    click(chart,'导出统计报告（全部可见部门）',()=>{
      const link=document.createElement('a');
      link.download='审查统计.json';
      link.href=URL.createObjectURL(new Blob([JSON.stringify({stats,days:report.days,heat:report.heat,closures:report.closures},null,2)],{type:'application/json'}));
      link.click();
      setTimeout(()=>URL.revokeObjectURL(link.href),5000);
    });
  }
  draw(state.stats);
  const applyDates=click(board,'筛选',async()=>{report=await api('list',{from:from.value,to:to.value});draw(report.stats);});
  chart.before(applyDates);
  const knowledge=section('制度条款检索');
  if (state.admin) {
    const panel=section('知识库向量索引');
    const meter=el(panel,'progress');
    const detail=el(panel,'p');
    detail.setAttribute('role','status');
    const usage=el(panel,'p');
    const checkReport=el(panel,'p');
    checkReport.setAttribute('role','status');
    const mb=bytes=>bytes==null?'不可用':(bytes/1048576).toFixed(1)+' MB';
    let timer;
    function draw(index) {
      meter.max=index.total || 1;
      meter.value=index.ready;
      const phase=index.paused?'已暂停':!index.available?'模型不可用或内存不足':index.failed?'有失败任务':
        index.ready===index.total?'索引就绪':index.running?'正在生成':'等待处理';
      detail.textContent=phase+' · '+index.documents+' 篇 · 向量 '+index.ready+'/'+index.total+
        ' · 重试中 '+index.retrying+' · 失败 '+index.failed;
      if (index.storage) usage.textContent='数据库 '+mb(index.storage.databaseBytes)+' · 向量 '+mb(index.storage.vectorBytes)+
        ' · 磁盘剩余 '+mb(index.storage.freeBytes);
    }
    async function update(action='index-status',fields={}) {
      clearTimeout(timer);
      const response=await api(action,fields);
      if (!panel.isConnected) return;
      draw(response.index);
      if (action==='index-check') {
        const check=response.check, s=check.segments;
        checkReport.textContent=(check.ok?'完整性检查通过':'完整性检查发现问题')+' · '+check.documents+' 篇 · 预期 '+s.expected+
          ' / 实际 '+s.present+' 段 · 就绪 '+s.ready+' · 待生成 '+s.pending+' · 失败 '+s.failed+
          ' · 损坏 '+s.invalid+' · 孤儿 '+s.orphan+' · 过期 '+s.stale+' · 缺失 '+s.missing;
      } else if (action==='index-rebuild') {
        const r=response.rebuild;
        checkReport.textContent='重建完成（'+(r.mode==='all'?'全量':'异常修复')+'）· 重置 '+r.reset+' 段（损坏 '+r.repaired+
          ' · 失败重试 '+r.retried+'）';
      }
      if (panel.open) timer=setTimeout(()=>update().catch(error=>{detail.textContent=error.message;}),3000);
    }
    panel.ontoggle=()=>{
      clearTimeout(timer);
      if (panel.open) update().catch(error=>{detail.textContent=error.message;});
    };
    click(panel,'暂停索引',()=>update('index-pause'));
    click(panel,'继续索引',()=>update('index-resume'));
    click(panel,'重试失败任务',()=>update('index-retry'));
    click(panel,'完整性检查',()=>update('index-check'));
    click(panel,'异常重建',async()=>{
      if (!window.confirm('将补齐缺失分段并重置损坏或失败的向量，确定执行异常重建？')) return;
      await update('index-rebuild',{mode:'repair'});
    });
    click(panel,'全量重建',async()=>{
      if (!window.confirm('将清空全部向量并重新生成，耗时较长，确定执行全量重建？')) return;
      await update('index-rebuild',{mode:'all'});
    });
  }
  const query=field(knowledge,'输入业务描述或条款关键词');
  const category=el(knowledge,'select');
  for(const value of ['','企业制度','法规','业务模板'])category.add(new Option(value || '全部分类',value));
  const authoritySel=el(knowledge,'select');
  for(const value of ['','法律法规','行业规范','集团制度','部门规定'])authoritySel.add(new Option(value ? '效力层级：' + value : '全部效力层级',value));
  const asOfInput=field(knowledge,'业务发生日期','date');
  asOfInput.value=new Date(Date.now()+28800000).toISOString().slice(0,10);
  const hits=el(knowledge,'div');
  click(knowledge,'查找条款',async()=>{
    const response=await api('search',{query:query.value,category:category.value,authority:authoritySel.value,asOf:asOfInput.value});
    hits.replaceChildren();
    if(response.engine==='bge-small-zh-v1.5')el(hits,'small','本地语义检索 · BGE-small-zh-v1.5');
    el(hits,'small','业务发生日期 '+response.asOf+(response.temporal?'（按历史版本核对）':'')+' · 效力层级 '+(authoritySel.value||'全部'));
    if(response.missing)el(hits,'p','部分向量尚未就绪，未编码条款使用词语匹配。');
    if(response.engine==='fallback')el(hits,'small','BGE 暂不可用，已使用本地词语检索');
    for(const item of response.hits)el(hits,'p',item.title+' v'+item.revision+(item.authority?' · '+item.authority:'')+(item.effective?' · 生效 '+item.effective:'')+' · 第 '+item.line+' 行第 '+(item.offset+1)+' 列 · '+
      (item.semantic?'向量匹配':'词语匹配')+' · 有效至 '+item.expires+' · '+item.quote);
    if(!response.hits.length)el(hits,'p','未找到匹配的生效条款');
  });
  click(knowledge,'制度冲突检测',async()=>{
    const result=await api('standard-conflicts',{asOf:asOfInput.value,authority:authoritySel.value});
    hits.replaceChildren();
    el(hits,'p','已检查 '+result.checked+' 项有效制度 · 发现冲突 '+result.conflicts.length+' 组（业务日期 '+result.asOf+'）');
    for(const c of result.conflicts){
      el(hits,'p','冲突 · '+c.topic+' · '+c.values.map(v=>v.title+' v'+v.revision+(v.authority?'（'+v.authority+'）':'')+'：'+v.raw+(v.effective?'（生效 '+v.effective+'）':'')+' 第'+v.line+'行').join('  vs  ')+' · 建议优先：'+c.recommended.map(v=>v.title+' '+v.raw).join('、'));
      el(hits,'small',c.hint);
    }
    if(!result.conflicts.length)el(hits,'p','未发现同一事项数值冲突。');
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
  const bg=section('后台双模型会审');
  const bgRoles=el(bg,'div');
  const bgChoices=[];
  for(const role of ['财务','事实核验','法务','合规','公文规范','信息安全','逻辑']){
    const label=el(bgRoles,'label');
    const box=el(label,'input');
    box.type='checkbox';box.value=role;box.checked=true;
    label.append(role);
    bgChoices.push(box);
  }
  const bgMode=el(bg,'select');
  for(const [value,label] of [['deep','深度审查（互查：主模型 + 复核模型交叉会审）'],['standard','标准审查（主模型单审）'],['fast','快速审查（仅本地规则与跨文件，不调用模型）'],['custom','自定义（按角色与第二模型开关）']])bgMode.add(new Option(label,value));
  const bgStance=el(bg,'select');
  for(const value of ['中立','甲方','乙方'])bgStance.add(new Option('审查立场：'+value,value));
  const bgDual=el(bg,'label');
  const bgDualBox=el(bgDual,'input');
  bgDualBox.type='checkbox';bgDualBox.checked=true;
  bgDual.append(' 自定义模式使用第二模型');
  el(bg,'p',desk.second?'主模型 + 复核模型后台执行；两侧引文重叠视为同一问题一致采纳，未被采纳的单侧意见保留人工复核。':'未配置独立复核模型，将仅用主模型后台执行。');
  const bgLog=el(bg,'div');
  let bgTimer;
  async function refreshBg(){
    clearTimeout(bgTimer);
    if(!root.isConnected||!bgLog.isConnected)return;
    const {jobs}=await api('bg-jobs');
    if(!root.isConnected||!bgLog.isConnected)return;
    bgLog.replaceChildren();
    for(const job of jobs){
      const row=el(bgLog,'details');
      el(row,'summary',(job.title||'任务 '+job.id)+' · '+job.state+' · '+job.done+'/'+job.total+(job.mode?' · '+job.mode:'')+(job.stance&&job.stance!=='中立'?' · '+job.stance+'视角':''));
      const control=(label,action)=>click(row,label,async()=>{
        await api(action,{id:job.id});
        await refreshBg();
      });
      if(['排队','重试'].includes(job.state))control('暂停','bg-pause');
      if(['暂停','失败'].includes(job.state))control('恢复','bg-resume');
      if(['排队','重试','暂停','失败','执行'].includes(job.state))control('取消任务','bg-cancel');
      if(job.error)el(row,'p','错误：'+job.error);
      if(job.result){
        const s=job.result.stats;
        el(row,'p','意见 '+s.findings+' 项 · 双模型一致 '+s.agreed+' · 争议采纳 '+s.adoptedByLocal+' · 待人工复核 '+(s.pendingReview??s.dismissed??0)+' · 本地规则 '+s.local);
        if(job.result.score){const sc=job.result.score;
          el(row,'p','综合评分 '+sc.overall+'（'+sc.grade+' '+sc.label+'）· 最高风险 '+sc.level+' · 严重 '+sc.counts['严重']+' · 高 '+sc.counts['高']+' · 中 '+sc.counts['中']+' · 低 '+sc.counts['低']+' · 提示 '+sc.counts['提示']+(job.result.stance?' · 立场 '+job.result.stance:''));}
        for(const f of job.result.local || [])el(row,'p','本地 · '+f.risk+' · '+f.role+' · 第 '+f.line+' 行 · '+f.issue+' · '+f.quote+(f.replacement?' — 建议：'+f.replacement.slice(0,120):''));
        for(const f of job.result.findings)el(row,'p',f.risk+' · '+f.role+' · 第 '+f.line+' 行 · '+f.issue+' · '+f.quote+' — '+f.basis);
        for(const f of job.result.suggestions || [])el(row,'p','文字建议 · '+f.model+' · '+f.quote+' — '+f.question);
        if(job.result.disputes.length){
          el(row,'p','争议与待人工复核：');
          for(const d of job.result.disputes)el(row,'p',d.line+' 行 · '+d.quote+' · '+d.proposedBy+'：'+d.question+' → '+d.resolution);
        }
      }
    }
    if(jobs.some(j=>['排队','执行','重试'].includes(j.state)))bgTimer=setTimeout(()=>refreshBg().catch(err=>{bgLog.textContent=err.message;}),2000);
  }
  click(bg,'提交后台会审',async()=>{
    const items=choices.filter(c=>c.box.checked).map(c=>space.drafts.indexOf(c.draft));
    const roles=bgChoices.filter(b=>b.checked).map(b=>b.value);
    if(!items.length || items.length>50)throw new Error('请选择 1 至 50 份草稿');
    if(!roles.length)throw new Error('请至少选择一个审查角色');
    await api('bg-enqueue',{version:space.version,items,roles,mode:bgMode.value,stance:bgStance.value,dual:bgDualBox.checked});
    await refreshBg();
  });
  await refreshBg();
  const learn=section('审查反馈学习');
  const learnLog=el(learn,'div');
  async function refreshLearn(){
    const data=await api('feedback-stats');
    learnLog.replaceChildren();
    el(learnLog,'p','统计范围：'+data.scope+' · 驳回率 ≥60%（≥3 条）的规则自动降一级，≥80%（≥5 条）降至“提示”，只降不升。');
    if(!data.rules.length)el(learnLog,'p','暂无反馈记录：在智能审查中心采纳或忽略意见并登记复审后自动累计。');
    for(const r of data.rules){
      const line=el(learnLog,'p',r.rule+' · 采纳 '+r.adopts+' / 驳回 '+r.dismisses+' · 驳回率 '+(r.dismissRate*100).toFixed(0)+'% · 策略 '+r.action+(r.issues?.length?' · 示例：'+r.issues[0]:''));
      if(state.admin)click(line,'清除该规则',async()=>{await api('feedback-reset',{rule:r.rule});await refreshLearn();});
    }
    if(state.admin&&data.rules.length)click(learnLog,'清空全部反馈',async()=>{await api('feedback-reset',{});await refreshLearn();});
  }
  click(learn,'刷新统计',refreshLearn);
  refreshLearn().catch(error=>{learnLog.textContent=error.message;});
  const obligationsPanel=section('履约风险预警');
  const obLog=el(obligationsPanel,'div');
  async function refreshObligations(){
    const data=await api('obligations');
    obLog.replaceChildren();
    const list=data.items||[];
    const alerts=list.filter(o=>!o.done&&o.daysLeft<=7);
    el(obLog,'p','业务日期 '+data.today+' · 未完成 '+list.filter(o=>!o.done).length+' 项 · 7 日内到期或逾期 '+alerts.length+' 项（自动推送每日一次，需配置 VAPID 并开启提醒）');
    for(const item of list.slice(0,60)){
      const line=el(obLog,'p',(item.status==='已逾期'||item.status==='今日到期'?'⚠ ':'')+item.kind+' · '+item.title+' · 到期 '+item.due+'（'+(item.daysLeft>=0?'剩余 '+item.daysLeft+' 日':'逾期 '+Math.abs(item.daysLeft)+' 日')+'）· '+item.status+' · 负责 '+item.actor);
      if(!item.done)click(line,'标记完成',async()=>{await api('obligation-done',{id:item.id});await refreshObligations();});
    }
    if(!list.length)el(obLog,'p','暂无履约事项：登记含日期的合同/审查记录后自动抽取交付、验收、付款、合同到期、续约与质保节点。');
  }
  click(obligationsPanel,'刷新预警',refreshObligations);
  refreshObligations().catch(error=>{obLog.textContent=error.message;});
  const graphPanel=section('企业知识图谱');
  const graphLog=el(graphPanel,'div');
  const graphQuery=field(graphPanel,'按关键词筛选节点（人员/部门/单位/案卷/合同编号）');
  let graphData=null;
  function drawGraph(){
    if(!graphData)return;
    graphLog.replaceChildren();
    const keyword=graphQuery.value.trim();
    const nodes=graphData.nodes.filter(n=>!keyword||(n.label+' '+n.id).includes(keyword));
    el(graphLog,'p','范围：'+graphData.scope+' · 节点 '+graphData.nodes.length+' · 关系 '+graphData.edgeCount+' · '+Object.entries(graphData.counts).map(([k,v])=>k+' '+v).join(' · '));
    for(const node of nodes.slice(0,80)){
      const related=graphData.edges.filter(e=>e.from===node.id||e.to===node.id).slice(0,6).map(e=>{
        const other=e.from===node.id?e.to:e.from;
        const target=graphData.nodes.find(n=>n.id===other);
        return (e.from===node.id?'→ ':'← ')+e.type+' · '+(target?target.label:other);
      }).join('；');
      el(graphLog,'p','['+node.type+'] '+node.label+(related?' — '+related:''));
    }
    if(!nodes.length)el(graphLog,'p','无匹配节点');
  }
  click(graphPanel,'刷新图谱',async()=>{graphData=await api('knowledge-graph');drawGraph();});
  graphQuery.oninput=drawGraph;
  const tasks=section('整改与复核 · '+state.tasks.filter(t=>t.state!=='已关闭').length+' 项待办');
  const pushState=state.push||{};
  el(tasks,'p',pushState.configured?(pushState.reminders?'自动催办已开启（每 30 秒扫描，VAPID 已配置）':'自动催办未开启：需设置 SAFE_OFFICE_REVIEW_REMINDERS=1'):'未配置 VAPID 密钥，无法推送提醒');
  const action = (parent,label,kind,task) => click(parent,label,async()=>{
    const note=window.prompt('填写处理意见，操作将记录当前登录人和时间');
    if(!note)return;
    await api(kind,{id:task.check_id,task:task.id,note});
    await reload();
  });
  for(const task of state.tasks){
    const line=el(tasks,'p',task.label+' · '+task.assignee+' · '+task.due+' · '+task.state+' · '+task.note);
    const delivery=(state.deliveries||[]).filter(d=>d.task===task.id).map(d=>d.status);
    if(delivery.length)el(line,'span',' · 提醒：'+delivery.join('、'));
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
  const deliveries=section('提醒与送达记录');
  if(!(state.deliveries||[]).length)el(deliveries,'p','暂无送达记录（需有到期/逾期整改任务并开启自动催办）');
  for(const d of state.deliveries||[])el(deliveries,'p',d.day+' · '+(d.label||d.task)+' → '+d.actor+' · '+d.status+' · 尝试 '+d.attempts+' 次'+
    (d.retry&&!d.accepted?' · 下次重试 '+new Date(d.retry).toLocaleString():''));
  if((state.notices||[]).length){
    el(deliveries,'h3','到期/逾期扫描记录');
    for(const n of state.notices)el(deliveries,'p',n.day+' · '+n.kind+' · '+(n.label||n.task)+' → '+n.assignee);
  }
  const trace=section('业务时间线与签章');
  el(trace,'p',desk.pdfSign?.configured?'签章证书：'+desk.pdfSign.subject+' · 有效期至 '+desk.pdfSign.validTo:'未配置 PDF 签章证书（可配置自签测试证书或企业证书）');
  const renderDiffBox=(parent,label,before,after)=>{
    const box=el(parent,'div');
    el(box,'p',label);
    const diff=el(box,'div');
    const beforeText=before?[before.title,before.body].join('\n\n'):'';
    const afterText=[after.title,after.body].join('\n\n');
    diff.innerHTML=window.UI.renderDiff(beforeText,afterText);
    return box;
  };
  const showVersionDiff=async(parent,id,seq,label)=>{
    const result=await api('version-diff',{id,seq});
    renderDiffBox(parent,label+(result.before?'':'（前版无快照）'),result.before,result.after);
  };
  for(const record of desk.history.filter(h=>h.findings)){
    const line=el(trace,'details');
    el(line,'summary',record.created.slice(0,10)+' · '+record.id.slice(0,8)+' · '+record.actor+(record.score!=null?' · 评分 '+record.score+' '+record.grade:'')+(record.stance&&record.stance!=='中立'?' · '+record.stance+'视角':''));
    const events=el(line,'div');
    click(line,'查看时间线',async()=>{
      const result=await api('timeline',{id:record.id});
      events.textContent='业务编号 '+result.series;
      for(const event of result.events){
        const row=el(events,'p',event.created+' · '+event.actor+' · '+event.action+' · '+event.note);
        if(event.seq&&event.snapshot){
          const holder=el(row,'span');
          click(holder,'修改前后对比',()=>showVersionDiff(holder,record.id,event.seq,'版本 #'+event.seq+' 修改前后对比'));
        }
      }
    });
    click(line,'历史版本',async()=>{
      const result=await api('versions',{id:record.id});
      const box=el(events,'div');
      el(box,'p','历史版本 '+result.versions.length+' 个');
      for(const version of result.versions){
        const row=el(box,'p','v'+version.seq+' · '+version.created+' · '+version.action+' · '+version.note);
        if(version.snapshot)click(row,'与前版对比',()=>showVersionDiff(row,record.id,version.seq,'版本 #'+version.seq+' 修改前后对比'));
        else el(row,'span',' · 无快照');
      }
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
    if(state.admin||record.actor===state.actor)click(line,'导出签章 PDF',async()=>{
      const timeline=await api('timeline',{id:record.id});
      const report=['审查报告','业务编号 '+timeline.series,'复审记录 '+record.id,'审查人 '+record.actor,'时间 '+record.created,
        ...(record.score!=null?['综合评分 '+record.score+'（'+record.grade+'）'+(record.delta?' · 风险变化 '+record.delta:'' )]:[]),
        ...record.findings.map(f=>f.risk+' · '+f.role+' · '+f.label+(f.reason?' · 忽略理由 '+f.reason:'')+(f.rule?' · 规则 '+f.rule:'')),
        '业务时间线',...timeline.events.map(e=>e.created+' · '+e.actor+' · '+e.action+' · '+e.note)].join('\n\n');
      const response=await fetch('/api/writing/export',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({title:'审查报告',body:report,format:'pdf',sign:true})});
      if(!response.ok)throw new Error((await response.json()).error.message);
      const link=document.createElement('a');
      link.href=URL.createObjectURL(await response.blob());
      link.download='审查报告-'+record.id.slice(0,8)+'-签章.pdf';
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
  const verifyLine=el(trace,'p');
  const pdfInput=field(verifyLine,'选择已签章 PDF 验真','file');
  pdfInput.accept='.pdf';
  click(verifyLine,'验真 PDF 签章',async()=>{
    const file=pdfInput.files[0];
    if(!file)throw new Error('请选择 PDF 文件');
    if(file.size>5*1024*1024)throw new Error('PDF 不超过 5 MB');
    const dataUrl=await new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result);
      reader.onerror=()=>reject(new Error('读取文件失败'));
      reader.readAsDataURL(file);
    });
    const base64=String(dataUrl).split(',')[1];
    const result=await window.API.post('/api/writing/verify-pdf',{file:base64});
    el(verifyLine,'p',(result.valid?'验签通过':'验签未通过')+' · '+
      (result.signer?result.signer.subject+' · 签发者 '+result.signer.issuer+' · 有效期至 '+result.signer.validTo:'')+
      (result.errors?.length?' · '+result.errors.join('；'):''));
  });
};
