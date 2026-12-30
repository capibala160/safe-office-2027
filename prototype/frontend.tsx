import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import {
  Activity, ArrowUpRight, Bot, ClipboardCheck, House, MessageSquare,
  Search, ShieldAlert, Sparkles, UserRound, Workflow, X,
} from 'lucide-react';

type Snapshot = {
  pending: number;
  runs: { id: string; status: string; goal: string; failures: number }[];
};

function Pulse({ approvals, snapshot }: { approvals: string; snapshot?: Snapshot }) {
  const recent = snapshot?.runs[0];
  return <nav className="pulse" aria-label="工作概览">
    <a href="#/approvals"><ClipboardCheck/><span>待我确认</span><strong>{approvals}</strong></a>
    <a href="#/intel?tab=alerts"><ShieldAlert/><span>待核对风险</span><strong>{snapshot?.pending ?? '—'}</strong></a>
    <a href={recent ? '#/agents?tab=runs&run=' + encodeURIComponent(recent.id) : '#/agents?tab=runs'}>
      <Activity/><span>{recent ? (recent.failures ? '步骤失败' : recent.status) : '协作任务'}</span>
      <b>{recent?.goal ?? (snapshot ? '暂无待跟进任务' : '加载中…')}</b><ArrowUpRight/>
    </a>
  </nav>;
}

class OfficePulse extends HTMLElement {
  static observedAttributes = ['snapshot'];
  root?: Root;
  connectedCallback() {
    this.root = createRoot(this);
    this.attributeChangedCallback();
  }
  attributeChangedCallback() {
    const data = this.getAttribute('snapshot');
    this.root?.render(<Pulse approvals={this.getAttribute('approvals') ?? '—'} snapshot={data ? JSON.parse(data) : undefined}/>);
  }
  disconnectedCallback() {
    this.root?.unmount();
    this.root = undefined;
  }
}
customElements.define('office-pulse', OfficePulse);

const open = (id: string) => document.getElementById(id)?.click();
function WorkspaceTools() {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [route, setRoute] = useState(location.hash);
  const [links, setLinks] = useState<{ label: string; href: string }[]>([]);
  function show() {
    const pages = Array.from(document.querySelectorAll<HTMLAnchorElement>('#workspace-nav .nav-item[href]'),
      a => ({ label: a.innerText.trim() || a.textContent!.trim(), href: a.hash }));
    setLinks([{ label: '流程设计器', href: '#/orchestration?tab=studio' }, ...pages]);
    setQuery('');
    dialog.current?.showModal();
  }
  useEffect(() => {
    function key(event: KeyboardEvent) {
      if ((event.ctrlKey || event.metaKey) && event.key === '/' && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        show();
      }
    }
    const change = () => setRoute(location.hash);
    window.addEventListener('keydown', key);
    window.addEventListener('hashchange', change);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('hashchange', change);
    };
  }, []);
  const matches = links.filter(link => link.label.includes(query.trim()));
  const active = (page: string) => (route || '#/dashboard').split('?')[0] === '#/' + page ? 'page' : undefined;
  return <>
    <nav className="phone-dock" aria-label="移动工作区">
      <a href="#/dashboard" aria-current={active('dashboard')}><House/>工作台</a>
      <a href="#/communications" aria-current={active('communications')}><MessageSquare/>消息</a>
      <button onClick={() => open('assistant-open')}><Sparkles/>AI 助手</button>
      <a href="#/approvals" aria-current={active('approvals')}><ClipboardCheck/>审批</a>
      <button onClick={() => open('nav-toggle')}><UserRound/>我的</button>
    </nav>
    <dialog className="jump" ref={dialog} aria-label="快捷导航">
      <header><Search/><input aria-label="搜索页面" placeholder="输入功能名称" value={query}
        onChange={e => setQuery(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter' && matches.length) {
            dialog.current?.close();
            location.hash = matches[0].href;
          }
        }}/><button aria-label="关闭" onClick={() => dialog.current?.close()}><X/></button></header>
      <section>{matches.map(({ label, href }) =>
        <a key={href} href={href} onClick={() => dialog.current?.close()}>
          {href.includes('studio') ? <Workflow/> : <ArrowUpRight/>}{label}
        </a>)}
        {!matches.length && <p>没有匹配的功能</p>}
      </section>
      <button onClick={() => { dialog.current?.close(); open('assistant-open'); }}><Bot/>打开办公助手</button>
    </dialog>
  </>;
}
createRoot(document.getElementById('workspace-tools')!).render(<WorkspaceTools/>);

// Legacy pages replace their subtrees on navigation. Release each island with its host.
class OfficeBlock extends HTMLElement {
  root?: Root;
  disconnectedCallback() {
    this.root?.unmount();
    this.root = undefined;
  }
}
customElements.define('office-block', OfficeBlock);
function mount(host: HTMLElement, content: ReactNode) {
  let block = host.firstElementChild;
  if (!(block instanceof OfficeBlock)) {
    block = document.createElement('office-block');
    host.replaceChildren(block);
  }
  const island = block as OfficeBlock;
  island.root ??= createRoot(island);
  island.root.render(content);
}

type Metric = [string, string, string | number, string];
export function metrics(host: HTMLElement, entries: Metric[]) {
  const icons: Record<string, typeof Activity> = {
    agents: Bot, approvals: ClipboardCheck, reviewdesk: ShieldAlert,
    decisions: Activity, cases: Workflow, contacts: UserRound, writing: ClipboardCheck,
    communications: MessageSquare, meetings: MessageSquare,
  };
  mount(host, entries.map(([symbol,title,value,detail]) => {
    const Icon = icons[symbol] || Activity;
    return <span className="metric" key={title}><i><Icon size={18}/></i>
      <span>{title} <strong>{value}</strong></span><small>{detail}</small></span>;
  }));
}

type Step = { id: string; agentId: string; title: string; stage: string; status: string; durationMs: number };
type Member = { id: string; name: string; model: string };
export function team(host: HTMLElement, steps: Step[], members: Member[], select: (id: string) => void) {
  const groups = new Map<string, Step[]>();
  for (const step of steps) {
    const list = groups.get(step.agentId) ?? [];
    list.push(step);
    groups.set(step.agentId, list);
  }
  mount(host, <section className="crew">
    <header><Bot size={20}/><strong>协作分工</strong><span>{groups.size} 位成员 · {steps.length} 个步骤</span></header>
    <div className="crew-grid">{Array.from(groups, ([id, tasks]) => {
      const member = members.find(item => item.id === id);
      return <article key={id}>
        <header><b>{(member?.name || id).slice(0,1)}</b><strong>{member?.name || id}</strong></header>
        <small>{member?.model} · 累计 {tasks.reduce((sum, s) => sum + (s.durationMs || 0),0)} ms</small>
        {tasks.map(s => <button type="button" key={s.id} onClick={() => select(s.id)}>
          <span>{s.stage} · {s.title}</span><em data-state={s.status}>{s.status}</em>
        </button>)}
      </article>;
    })}</div>
  </section>);
}

type Department = { name: string; count: number; total: number; pending: number };
type Day = { date: string; total: number; pending: number };
type Close = { date: string; assigned: number; closed: number };
type Report = { stats: Department[]; days: Day[]; closures: Close[]; heat: (Day & { name: string })[] };
function RiskDashboard({ report }: { report: Report }) {
  const [department, choose] = useState('');
  const stats = report.stats.filter(d => !department || d.name === department);
  const days = (department ? report.heat.filter(d => d.name === department) : report.days)
    .slice().sort((a,b) => a.date.localeCompare(b.date));
  const total = stats.reduce((n,d) => n+d.total,0);
  const pending = stats.reduce((n,d) => n+d.pending,0);
  const max = Math.max(1,...days.map(d => d.total));
  const closureMax = Math.max(1,...report.closures.flatMap(d => [d.assigned,d.closed]));
  const dates = days.slice(-30).map(d => d.date);
  const matrix = new Map(report.heat.map(d => [JSON.stringify([d.name,d.date]),d]));
  return <section className="risk-board">
    <header><strong>风险驾驶舱</strong>
      <select aria-label="查看部门" value={department} onChange={e => choose(e.target.value)}>
        <option value="">全部可见部门</option>
        {report.stats.map(d => <option key={d.name}>{d.name}</option>)}
      </select>
    </header>
    <div className="risk-summary">
      <span>审查次数<b>{stats.reduce((n,d) => n+d.count,0)}</b></span>
      <span>意见总数<b>{total}</b></span><span>待处理<b>{pending}</b></span>
      <span>待处理占比<b>{total ? (100*pending/total).toFixed(1)+'%' : '—'}</b></span>
    </div>
    <div className="risk-columns">
      <section><h3>部门对比 · 待处理 / 意见总数</h3>
        {stats.slice().sort((a,b) => b.pending-a.pending).map(d =>
          <button type="button" key={d.name} onClick={() => choose(department ? '' : d.name)}>
            <span>{d.name}</span><progress max={Math.max(1,d.total)} value={d.pending}/>{d.pending} / {d.total}
          </button>)}
        {!stats.length && <p>该范围暂无记录</p>}
      </section>
      <section><h3>每日意见 · <span>待处理</span> / 总数</h3>
        <div className="daily-bars">{days.slice(-30).map(d => <div key={d.date} title={d.date+' · 待处理 '+d.pending+' / '+d.total}>
          <small>{d.pending}/{d.total}</small>
          <i style={{height: 96*d.total/max}}><b style={{height: 96*d.pending/max}}/></i>
          <small>{d.date.slice(5)}</small>
        </div>)}</div>
        {!days.length && <p>暂无趋势数据</p>}
      </section>
    </div>
    <h3>部门待处理风险热力图</h3>
    <div className="review-heat"><table><thead><tr><th>部门</th>
      {dates.map(date => <th key={date}>{date.slice(5)}</th>)}</tr></thead>
      <tbody>{stats.map(d => <tr key={d.name}><th>{d.name}</th>{dates.map(date => {
        const point = matrix.get(JSON.stringify([d.name,date]));
        if (!point) return <td key={date}>—</td>;
        const tone = point.pending > point.total/2 ? 'high' : point.pending ? 'some' : 'clear';
        return <td key={date} data-tone={tone} title={date+' · '+d.name+' · '+point.pending+'/'+point.total}>{point.pending}</td>;
      })}</tr>)}</tbody></table></div>
    <small>最近 30 个有记录的日期 · 待处理占比超过一半为橙红色，有待处理为黄色，全部处理为绿色。</small>
    <h3>整改趋势 · 全部可见部门</h3>
    {report.closures.map(d => <div key={d.date} className="closure-line">
      <span>{d.date}</span><progress aria-label="分派" value={d.assigned} max={closureMax}/>分派 {d.assigned}
      <progress aria-label="关闭" value={d.closed} max={closureMax}/>关闭 {d.closed}
    </div>)}
    {!report.closures.length && <p>当前范围内暂无整改记录</p>}
  </section>;
}
export function dashboard(host: HTMLElement, report: Report) {
  mount(host, <RiskDashboard report={report}/>);
}

export function findings(host: HTMLElement, risks: string[], current: string, filter: (risk: string) => void) {
  const levels = ['全部','严重','高','中','低','提示'];
  mount(host, <nav className="finding-tabs" aria-label="按风险定位">
    {levels.map(level => {
      const count = level === '全部' ? risks.length : risks.filter(risk => risk === level).length;
      return <button type="button" key={level} aria-pressed={current === level}
        disabled={!count && level !== '全部'} onClick={() => filter(level)}>{level} {count}</button>;
    })}
  </nav>);
}
