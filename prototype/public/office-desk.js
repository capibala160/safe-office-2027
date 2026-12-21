'use strict';

window.officeDesk = async function officeDesk(root) {
  const url = '/api/writing/workbench';
  root.innerHTML = '<section class="card"><div class="spread"><h1>审查工作台</h1><a class="btn" href="#/writing">打开智能写作</a></div>' +
    '<div role="status">正在读取审查记录…</div><div data-stats></div></section>' +
    '<section class="card"><h2>文稿复审</h2><div data-drafts></div></section>' +
    '<section class="card"><h2>制度与法规</h2><div data-standards></div></section>' +
    '<section class="card"><h2>最近审查</h2><div data-history></div></section>';
  const get = name => root.querySelector('[data-' + name + ']');
  const status = root.querySelector('[role=status]');
  function row(parent, label) {
    const p = document.createElement('p');
    p.textContent = label;
    parent.append(p);
    return p;
  }
  try {
    const [desk, space, library] = await Promise.all([window.API.get(url), window.API.get('/api/writing/space'), window.API.get('/api/documents')]);
    if (!status.isConnected) return;
    const { history, standards, admin } = desk;
    const center = document.createElement('section');
    center.className = 'card review-center';
    root.append(center);
    window.reviewCenter(center,desk,space,()=>window.officeDesk(root)).catch(error=>{center.textContent=error.message;});
    const pending = history.filter(h => h.pending > 0).length;
    const counts = new Map();
    for (const entry of history) {
      for (const role of JSON.parse(entry.roles)) counts.set(role, (counts.get(role) || 0) + 1);
    }
    status.textContent = (admin ? '全员' : '本人') + '最近 ' + history.length + ' 次检查 · 含待处理事项 ' + pending +
      ' 次 · 无待处理事项 ' + (history.length - pending) + ' 次 · 已关联送审 ' + history.filter(h => h.operation).length + ' 次';
    get('stats').textContent = Array.from(counts, ([role,n]) => role + ' ' + n + ' 次').join(' · ');
    const { total, resolved, waived, trend } = desk.stats;
    row(get('stats'), '问题整改率 ' + (total ? (100 * resolved / total).toFixed(1) + '%' : '暂无数据') +
      ' · 复审未再检出 ' + resolved + '/' + total + ' · 已说明忽略 ' + waived + ' · ' + (desk.required ? '全员强制复审' : '自选登记复审'));
    const chart = document.createElement('details');
    chart.innerHTML = '<summary>每日风险趋势与统计口径</summary>';
    row(chart,'最近 100 次登记按 UTC 日期汇总。按同稿角色、问题和引文逐项比对，最新复审消失计入整改，忽略单列。');
    for (const day of trend.slice().reverse()) row(chart,day.day + ' · 检查 ' + day.checks + ' 次 · 严重 ' + (day.serious || 0) + ' · 高风险 ' + day.high + ' · 中等 ' + day.verify + ' · 低 ' + (day.low || 0) + ' · 提示 ' + (day.info || 0));
    get('stats').append(chart);
    const drafts = space.drafts.filter(d => !d.trash && d.body);
    for (const draft of drafts) {
      const line = row(get('drafts'), (draft.title || '未命名稿') + ' · ' + (draft.checkId ? '已记录审查' : '待检查') + ' ');
      const link = document.createElement('a');
      link.className = 'btn ghost small';
      link.href = '#/writing';
      link.textContent = '打开审查';
      link.onclick = () => { window.officeReviewTarget = { title: draft.title, time: draft.time, body: draft.body }; };
      line.append(link);
    }
    if (!drafts.length) row(get('drafts'), '暂无已同步文稿');
    for (const file of library.items.filter(d => !d.deleted && !d.tainted && d.level !== '机密')) {
      const current = standards.find(item => item.doc === file.id);
      if (!admin && !current) continue;
      const line = row(get('standards'), file.title + (current ? ' · ' + current.category + ' v' + current.revision +
        (current.authority ? ' · ' + current.authority : '') + (current.effective ? ' · 生效 ' + current.effective : '') +
        ' · 至 ' + current.expires + (current.valid ? ' · 生效' : ' · 失效或已变更') : ''));
      if (!admin) continue;
      const category = document.createElement('select');
      for (const name of ['企业制度','法规','业务模板']) category.add(new Option(name,name));
      category.value = current?.category || '企业制度';
      const authority = document.createElement('select');
      for (const name of ['', '法律法规', '行业规范', '集团制度', '部门规定']) authority.add(new Option(name || '效力层级（可选）', name));
      authority.value = current?.authority || '';
      const effective = document.createElement('input');
      effective.type = 'date';
      effective.value = current?.effective || '';
      effective.title = '生效日期（可选，留空按发布时间）';
      const expires = document.createElement('input');
      expires.type = 'date';
      expires.value = current?.expires || '';
      const publish = document.createElement('button');
      publish.className = 'btn ghost small';
      publish.textContent = current ? '发布新版' : '登记依据';
      publish.onclick = async () => {
        publish.disabled = true;
        try {
          const { document: doc } = await window.API.get('/api/documents/' + encodeURIComponent(file.id));
          if (!doc.body) throw new Error('请先授权读取正文');
          await window.API.post(url,{ action:'publish', doc:file.id, category:category.value, expires:expires.value,
            authority: authority.value, effective: effective.value,
            sources:[file.id], sourceHashes:{ [file.id]:doc.documentHash }, revision:current?.revision });
          if (status.isConnected) await window.officeDesk(root);
        } catch (err) { window.UI.toast(err.message,'error'); }
        finally { publish.disabled = false; }
      };
      line.append(authority, effective, category, expires, publish);
      if (current) {
        const historyButton = document.createElement('button');
        historyButton.className = 'btn ghost small';
        historyButton.textContent = '历史版本';
        const versions = document.createElement('div');
        line.append(historyButton,versions);
        historyButton.onclick = async () => {
          try {
            const response = await window.API.post(url,{ action:'history',doc:file.id });
            versions.replaceChildren();
            for (const item of response.versions) {
              const entry = document.createElement('details');
              const caption = document.createElement('summary');
              caption.textContent = 'v' + item.revision + ' · ' + item.category + (item.authority ? ' · ' + item.authority : '') + (item.effective ? ' · 生效 ' + item.effective : '') + ' · ' + item.editor + ' · 有效至 ' + item.expires;
              const snapshot = document.createElement('pre');
              snapshot.style.whiteSpace = 'pre-wrap';
              entry.append(caption,snapshot);
              entry.ontoggle = async () => {
                if (!entry.open || snapshot.textContent) return;
                try {
                  const result = await window.API.post(url,{ action:'history',doc:file.id,revision:item.revision });
                  snapshot.textContent = result.version?.snapshot || '升级前仅有版本摘要 · ' + item.digest;
                } catch (err) { snapshot.textContent = err.message; }
              };
              versions.append(entry);
            }
          } catch (err) { window.UI.toast(err.message,'error'); }
        };
      }
    }
    if (!get('standards').children.length) row(get('standards'),'暂无授权制度');
    for (const h of history) {
      if (h.findings?.length) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = '查看逐项记录 · ' + h.id.slice(0,8);
        details.append(summary);
        for (const issue of h.findings) row(details,issue.risk + ' · ' + issue.role + ' · ' + issue.label + (issue.reason ? ' · 忽略理由 ' + issue.reason : ''));
        get('history').append(details);
      }
      let deltaNote = '';
      if (h.delta) { try { const c = JSON.parse(h.delta).counts; deltaNote = ' · 较上次 已消除 ' + c.resolved + ' / 新增 ' + c.added + ' / 仍存在 ' + c.persisting; } catch { /* 旧记录 */ } }
      row(get('history'), new Date(h.created).toLocaleString() + ' · ' + (h.actor || '演示') + ' · ' +
        h.total + ' 项意见 · 待处理 ' + h.pending + ' 项' + (h.score != null ? ' · 综合评分 ' + h.score + '（' + h.grade + '）' : '') +
        deltaNote + ' · ' + h.id.slice(0,8) + (h.operation ? ' · ' + h.operation : ''));
    }
  } catch (error) { status.textContent = error.message; }
};

window.Views.reviewdesk = async function reviewdesk(root) {
  await window.officeDesk(root);
};
