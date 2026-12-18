import { useEffect, useState } from 'react';
import type { AppSnapshot, TraceItem } from '../types';
import { rpc } from '../lib/bridge';
import { formatClockTime } from '../lib/format';
import { MacButton, Pill, SectionTitle } from '../components/ui';
import { Dropdown } from '../components/Dropdown';

const decisionLabels:Record<string,string>={all:'全部决策',participation:'接话对象',relationship:'称呼尺度',reply:'回复策略',
  gesture:'表情与反应',memory:'记忆取舍',experience:'经历与日记',care:'主人私聊牵挂',tool:'工具意图',emotion:'情绪'};
const adviceLabels:Record<string,string>={skip:'不主动接话',neutral:'保持自然距离',familiar:'使用已有普通称呼',
  answer:'认真回答',banter:'自然接梗',comfort:'先倾听',silent:'保持沉默',none:'不建议',sticker:'搭配图片表情',
  face:'可用原生表情',like:'点赞',heart:'比心',poke:'回戳',default:'按现有证据规则',omit:'跳过材料',
  soon:'稍后跟进',tomorrow:'次日跟进',finish:'结束同一事项',repo:'仓库',file:'文件',image:'绘图',song:'音频',search:'公开搜索',other:'其他工具'};
type Source = 'group' | 'private' | 'runtime';
type Dashboard = {items:TraceItem[];incidents?:{reason:string;count:number;lastAt:number;turn:string}[];recovered?:number;failed?:number};
const stageNames:Record<string,string>={received:'接收',queue:'排队',judgment:'判断',context:'构造上下文',generation:'生成',
  ledger:'账本保存',reserve:'预留防重记录',submit:'提交正式回复',fetch:'读取正文',recovery:'补读',delivery:'回发',ack:'QQ 回执',turn:'本轮结果',runtime:'后台'};
const clues:Record<string,string>={
  'judgment:error':'旧版判断调用失败，未记录具体原因',
  'judgment:timeout':'旧版判断超时',
  'judgment:invalid':'判断结果缺少有效字段',
  NO_CANDIDATE:'快问快答没有可用模型，请检查插件的模型和账号连接。',
  BAD_MODEL_OUTPUT:'判断模型返回的内容缺少有效的回复决定。',
  RATE_LIMITED:'快问快答调用过于频繁，本轮没有重复请求。',
  INVALID_PARAMS:'判断请求未通过宿主参数检查。',
  CANCELLED:'本次判断已取消。',
  JUDGE_BUSY:'判断服务繁忙，本轮不主动插话。',
  JUDGE_FAILED:'快问快答调用失败，宿主没有提供更具体的错误。',
  IM_OUTPUT_UNAVAILABLE:'运行已完成，原输出仍未可读。可在 Cindy 查看对应会话。',
  IM_OUTPUT_MISSING:'宿主未给出输出编号。检查 Cindy 的运行结果。',
  IM_OUTPUT_INVALID:'输出身份、时间或格式校验未通过。',
  IM_SESSION_CHANGED:'原会话已变化，检查当前群绑定。',
  IM_BINDING_CHANGED:'绑定已变化，检查 QQ 与伙伴的当前配对。',
  TIMEOUT:'该阶段超出等待期限。查看本轮各阶段及降级结果。',
  DELIVERY_UNKNOWN:'QQ 送达结果不明。先核对原 QQ 会话。',
  NOT_SENT:'QQ 未接受发送。检查连接状态和会话回复策略。',
  PERMISSION_DENIED:'当前宿主拒绝读取。核对该会话的权限。',
  RESPONSE_TOO_LARGE:'单次读取响应过大。桥接会缩小分页。',
  PAYLOAD_TOO_LARGE:'单次读取响应过大。桥接会缩小分页。',
  RECOVERY_LIMIT:'补读服务忙。已保护当前运行的原始消息范围。',
  RECOVERY_INTERRUPTED:'补读未留下终态。可在原 Cindy 会话核对，重启后不会重放。',
  MEDIA_DECODER:'检查已加载的媒体解码器和素材大小。'
};
const failures = [ ['', '全部记录'], ['all_errors', '全部异常'], ['timeout', '超时'], ['session', '会话与回执'],
  ['media', '表情读取'], ['error', '其他异常'] ] as const;
const phases = [ ['judgment','判断'], ['generation','生成'], ['fetch','取回'], ['delivery','回传'] ] as const;
const labels: Record<string, string> = {ok:'完成', error:'异常', retry:'重试', partial:'部分完成', skip:'跳过', timeout:'超时',
  reply:'准备回复', delivered:'已收到回执', invalid:'结果无效', ignore:'忽略', send:'发送', react:'反应',
  silent:'正常沉默', pending:'处理中', skipped:'跳过', empty:'正文未出现', too_large:'响应过大', missing:'未取得',
  denied:'无权限', unsupported:'宿主不支持', unverified:'缺少回执字段', recovered:'已找回', exhausted:'补读结束',
  accepted:'已接受', not_sent:'明确未发', unknown:'送达未知', busy:'限流', expired:'已过期', degraded:'已降级'};

export function TraceView({snap}: {snap:AppSnapshot}) {
  const [source, setSource] = useState<Source>('group');
  const [groupId, setGroupId] = useState('');
  const [problem, setProblem] = useState('');
  const [purpose,setPurpose]=useState('');
  const [reload, setReload] = useState(0);
  const [dashboard,setDashboard] = useState<Dashboard>({items:[]});
  const rows=dashboard.items;
  const [turn,setTurn]=useState('');
  const setRows=(items:TraceItem[])=>setDashboard({items});
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setRows([]); setLoading(true); setFailed(false);
    rpc<Dashboard>('diagnostics.traces', {source, groupId:source==='group' && groupId || undefined, problem:turn?undefined:problem||undefined, turn:turn||undefined,decisionPurpose:turn?undefined:purpose||undefined,limit:80})
      .then(data => {if(current)setDashboard({...data,items:data.items??[]});})
      .catch(() => {if(current)setFailed(true);})
      .finally(() => {if(current)setLoading(false);});
    return () => {current=false;};
  }, [source,groupId,problem,turn,purpose,reload]);
  return <section className="pb-5 flex flex-col gap-4" aria-label="判定轨迹">
    <SectionTitle title="判定轨迹" />
    <div className="flex flex-wrap items-center gap-2">
      <Dropdown<Source> label="消息来源" value={source}
        options={[{value:'group',label:'群聊'},{value:'private',label:'私聊'},{value:'runtime',label:'插件后台'}]}
        onChange={value=>{setRows([]);setTurn('');setGroupId('');setSource(value);}} />
      {source==='group' && <Dropdown label="群聊" value={groupId}
        options={[{value:'',label:'所有启用或保存的群'}, ...snap.groups
          .filter(group=>Object.hasOwn(snap.config.groupPolicies,group.groupId))
          .map(group=>({value:group.groupId,label:group.groupName}))]}
        onChange={value=>{setRows([]);setTurn('');setGroupId(value);}} />}
      <Dropdown label="异常类型" value={problem} options={failures.map(([value,label])=>({value,label}))}
        onChange={value=>{setRows([]);setTurn('');setProblem(value);}} />
      <Dropdown label="决策用途" value={purpose} options={[{value:'',label:'全部阶段'},
        ...Object.entries(decisionLabels).map(([value,label])=>({value,label}))]}
        onChange={value=>{setRows([]);setTurn('');setPurpose(value);}} />
      <MacButton size="sm" onClick={()=>setReload(value=>value+1)}>刷新</MacButton>
    </div>
    {turn&&<div className="flex flex-wrap items-center gap-2 text-[12px]">当前轮次 {turn.slice(0,8)}
      <MacButton size="sm" onClick={()=>setTurn('')}>返回全部轮次</MacButton>
    </div>}
    {!loading&&!failed&&<section className="mac-card px-3 py-2 text-[12px]" aria-label="本地排障">
      <h3 className="font-semibold">最近七天 · 本地排障</h3>
      <p>找回 {dashboard.recovered??0} 轮 · 补读未完成 {dashboard.failed??0} 轮</p>
      {dashboard.incidents?.map(issue=><div key={issue.reason} className="flex flex-wrap items-start gap-2 py-2">
        <div className="min-w-0 flex-1 break-words"><strong>{issue.count} 轮</strong> · {clues[issue.reason]??issue.reason} · {formatClockTime(issue.lastAt)}</div>
        <MacButton size="sm" onClick={()=>setTurn(issue.turn)}>定位最近一轮</MacButton>
      </div>)}
    </section>}
    {loading || failed || !rows.length ? <p role="status" className="text-[var(--c-ink-2)] text-sm">
      {loading?'正在读取…':failed?'轨迹暂时无法读取':'该筛选下暂无轨迹'}</p> :
      <div className="mac-card px-3 divide-y divide-[var(--c-hairline)]">
        {rows.map((row,index)=><article key={row.id||row.turn+':'+index} className="py-3 flex flex-col gap-1.5 min-w-0">
          <div className="flex items-center flex-wrap gap-2 text-[12px] text-[var(--c-ink)]">
            <Pill tone={['ok','accepted','recovered'].includes(row.status||row.decision)?'green':['error','timeout','unknown','denied'].includes(row.status||row.decision)?'red':'neutral'}>{row.reason==='LEDGER_OUTCOME_UNKNOWN'?'写入未知':labels[row.status||row.decision]||row.status||row.decision}</Pill>
            <span className="break-words min-w-0">{row.summary||row.message||stageNames[row.stage]||row.stage}</span>
            {row.groupId&&!groupId&&<span className="text-[var(--c-ink-2)] break-words">{snap.groups.find(group=>group.groupId===row.groupId)?.groupName||row.groupId}</span>}
            <span className="text-[var(--c-ink-2)] ml-auto tabular-nums">{formatClockTime(row.at??row.timestamp)}</span>
          </div>
          {row.decisionEvidence&&<div className="text-[12px] break-words">
            <p>{decisionLabels[row.decisionEvidence.purpose]??row.decisionEvidence.purpose} · {row.decisionEvidence.verdict?
              adviceLabels[row.decisionEvidence.verdict]??(/^r[0-7]$/.test(row.decisionEvidence.verdict)?'选本轮消息 '+(Number(row.decisionEvidence.verdict[1])+1):row.decisionEvidence.verdict):'无可靠建议'}</p>
            <p>{row.decisionEvidence.adopted==='used'?'已采用':row.decisionEvidence.adopted==='blocked'?'被程序拦截':'按规则回退'}
              {' · '}{row.decisionEvidence.mode==='native'?'原生决策':row.decisionEvidence.mode==='llm_simulated'?'文本模拟决策':'执行方式未返回'}
              {' · '}{row.decisionEvidence.receipt?.model??'无型号回执'}</p>
          </div>}
          {row.reason&&<p className="text-[12px] text-[var(--c-ink-2)] break-words">{row.error?
            <><code>{row.reason}</code> · {row.error.message}</>:row.stage==='judgment'&&row.reason==='TIMEOUT'?
              (row.status==='degraded'?'判断超时，仍会尝试回复定向消息。':'判断超时，本轮跳过主动接话。'):
              clues[row.reason]??row.reason}</p>}
          {row.stage==='judgment'&&row.route?.actual?.model&&<span className="text-[12px] break-all text-[var(--c-ink-2)]">
            判断模型 · {row.route.actual.model}
          </span>}
          {row.error&&<div className="text-[12px] break-words">
            {row.error.requestBytes!=null&&<p>整笔请求 {row.error.requestBytes.toLocaleString()} 字节
              {row.error.requestLimit==null?'':` · 单次上限 ${row.error.requestLimit.toLocaleString()} 字节`}</p>}
            {row.error.frames.length>0&&<details><summary className="cursor-pointer">查看脱敏栈帧</summary>
              <ul>{row.error.frames.map((frame,index)=><li key={index}><code className="break-all">{frame}</code></li>)}</ul></details>}
          </div>}
          <div className="text-[12px] flex flex-wrap items-center gap-2">
            {row.elapsed!=null&&<span>{row.elapsed} ms</span>}
            {row.stage==='judgment'&&row.budgetMs!=null&&<span>等待上限 {row.budgetMs/1000} 秒</span>}
            {row.attempts!=null&&row.attempts>0&&<span>第 {row.attempts} 次读取</span>}
            {row.pages!=null&&row.pages>0&&<span>{row.pages} 页</span>}
            {row.persona&&<span className="break-all">全局人设 {row.persona.configured?'已配置':'默认'} · {row.persona.length} 字符
              {row.persona.version==null?'':' · 设置修订 '+row.persona.version}</span>}
            {row.turn&&!turn&&<MacButton size="sm" onClick={()=>setTurn(row.turn!)}>查看此轮 {row.turn.slice(0,8)}</MacButton>}
          </div>
          {row.timing&&phases.some(([name])=>row.timing?.[name]!=null)&&<dl className="grid grid-cols-3 gap-2 text-[12px] text-[var(--c-ink)]">
            {phases.map(([name,label])=><div key={name}><dt className="text-[var(--c-ink-2)]">{label}</dt>
              <dd className="tabular-nums">{row.timing?.[name]==null?'未知':`${row.timing[name]} ms`}</dd></div>)}
          </dl>}
        </article>)}
      </div>}
  </section>;
}
