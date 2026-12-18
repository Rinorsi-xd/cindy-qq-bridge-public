// Run from the repo root after the UI build: node ui-src/test/dropdown-browser.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const {pathToFileURL} = require('node:url');

const root = path.resolve(__dirname, '../..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-dropdown-'));
const screenshotDir = process.env.QQ_DROPDOWN_SCREENSHOTS;
const {png}=require('../../test/fixtures/review-png.cjs');
const {createReleaseAnnouncements}=require('../../node/release-announcements.cjs');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'ghost.json'), 'utf8'));
const publicRepo = 'https://github.com/Rinorsi-xd/cindy-qq-bridge-public';
const aboutUrls = [publicRepo, publicRepo + '/blob/main/LICENSE', publicRepo + '/issues'];
const about = 'section[aria-label="关于与开源"]';
const model = '同名模型 · ' + 'VeryLongModelName'.repeat(7);
const providerA = 'byok-11111111-1111-4111-8111-111111111111';
const providerB = 'byok-22222222-2222-4222-8222-222222222222';
const directory = [
  {name:model, model:'test-model-a', providerId:providerA, mode:'native'},
  {name:model + ' · ' + providerB, model:'test-model-b', providerId:providerB, mode:'llm_simulated'},
  ...Array.from({length:32}, (_, n) => ({name:'样例决策模型 '+n, model:'other-'+n, providerId:'xd', mode:'native'})),
];
const sourceLabel = '示例供应商';
let snapshot, available, actions, releases;
const json = (res, value) => res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(value));
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/wake') return res.writeHead(200).end();
  if (url.pathname === '/agent-models') return json(res, {models:[providerA,providerB].map(providerId=>({providerId,providerName:sourceLabel}))});
  if (url.pathname === '/sim-rpc') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const {action,payload} = JSON.parse(Buffer.concat(chunks));
    actions.push({action,payload});
    let data = {items:[]};
    if (action === 'get_state') data = snapshot;
    if (action === 'releases.open') data = releases.open(payload);
    if (action === 'releases.read') data = releases.markRead(payload);
    if (action === 'life.organized') data={rooms:[['group:1101',{
      memories:[],experiences:[],care:[],impressions:[{
        id:'member:1101:1401',kind:'impression',title:'阿北',content:'一起聊游戏',visibility:'group',
        at:Date.now(),sourceGroupId:'1101',editable:false,forgettable:true,relationship:{
          level:'熟络',score:66,count:3,dates:1,interaction:36,continuity:0,trust:0,
          facts:{address:'阿北',likes:['独立游戏'],boundaries:['别给我剧透'],jokes:['纸船船长']},
        }
      }]
    }]]};
    if (action === 'diagnostics.traces') {
      const turn='11111111-1111-4111-8111-111111111111';
      const at=Date.now();
      data={items:[{turn,at,stage:'fetch',status:'missing',elapsed:900,attempts:2,reason:'IM_OUTPUT_UNAVAILABLE'},
        {turn,at,stage:'reserve',status:'error',reason:'INVALID_REQUEST',
          error:{message:'宿主拒绝请求参数。',requestBytes:262166,requestLimit:262144,frames:['main.js:31:27']}},
        {turn,at,stage:'context',status:'ok',persona:{configured:true,length:42,version:7}}],
        incidents:[{turn,reason:'IM_OUTPUT_UNAVAILABLE',count:1,lastAt:at}],recovered:1,failed:0};
    }
    if (action === 'tickets.image_preview') data={mime:'image/png',base64:png(payload.index===0?10:200).toString('base64'),nextOffset:null};
    if (action === 'history.read') {
      const card={ref:'synthetic-ref',time:'样例时间 上海',role:'member',speaker:'样例成员',text:'这条讨论是只读资料',
        forward:false,reply:{ref:'reply-ref',speaker:'另一成员',text:'引用示例'},mentions:[{label:'伙伴'}],
        attachments:{images:1,files:0,videos:0,links:[]}};
      data={items:[card],status:'ok',coverage:{rows:1},...(payload.op==='context'?{anchor:card,participants:['样例成员']}:{} )};
    }
    if (action === 'routes.list') data={items:[{id:'demo-judge',purpose:'judge',at:Date.now(),requested:null,
      actual:{model:'gpt-4o',providerId:null},verification:'unverified',status:'unverified',latencyMs:983,
      stages:{generation:null},source:'response'}],nextCursor:null};
    if (action === 'capability.check') data = {connected:true,loggedIn:true};
    if (action === 'capability.verify_owner') {
      assert.equal(payload.confirmed,true);
      Object.assign(snapshot.companion.capabilities.ownerPrivate,{canVerify:false,verifiedAt:Date.now(),verification:'send_only'});
      data = {kind:'send_only'};
    }
    if (action.startsWith('work_grants.')) {
      if (action==='work_grants.put') snapshot.grants=[{...payload,id:'sample-grant',active:true,expiresAt:Date.now()+86400000}];
      if (action==='work_grants.revoke') snapshot.grants=[];
      data = {items:snapshot.grants??[]};
    }
    if (action === 'emotion.models') data = {status:'available',items:available};
    if (action === 'patch_config') {
      Object.assign(snapshot.config,payload.patch);
      snapshot.configVersion++;
      snapshot.revision++;
      data = {state:snapshot};
    }
    return json(res, {ok:true,data});
  }
  if (!/^\/ui\/(?:(?:main-view|settings)\.html|assets\/[\w.\-]+)$/u.test(url.pathname)) return res.writeHead(404).end();
  const file = path.join(root, url.pathname.slice(1));
  if (!fs.existsSync(file)) return res.writeHead(404).end();
  const mime = {'.js':'application/javascript','.css':'text/css','.html':'text/html; charset=utf-8'};
  res.setHeader('Content-Type',mime[path.extname(file)]);
  fs.createReadStream(file).pipe(res);
});

async function until(read, label) {
  for (let i=0; i<160; i++) {
    try { const value = await read(); if (value) return value; } catch {}
    await delay(40);
  }
  throw new Error('Preview condition not met: '+label);
}

async function run() {
  const broadcast = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = undefined;
  globalThis.window = {location:{search:'?preview=1'}};
  const {rpc} = await import(pathToFileURL(path.join(root,'ui-src/src/lib/bridge.ts')));
  const seed = await rpc('get_state');
  globalThis.BroadcastChannel = broadcast;
  delete globalThis.window;
  const chromePath = process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const chrome = spawn(chromePath, ['--headless=new','--disable-gpu','--disable-extensions','--disable-background-networking',
    '--no-first-run','--remote-debugging-port=0','--user-data-dir='+profile,'about:blank'], {stdio:'ignore',windowsHide:true});
  let socket;
  try {
    const port = await until(()=>fs.readFileSync(path.join(profile,'DevToolsActivePort'),'utf8').split(/\r?\n/u)[0],'Chrome');
    const page = await until(async () => (await (await fetch('http://127.0.0.1:'+port+'/json/list')).json())
      .find(target=>target.type==='page'),'browser target');
    socket = new WebSocket(page.webSocketDebuggerUrl);
    await once(socket,'open');
    let sequence = 0;
    const pending = new Map();
    socket.addEventListener('message', event => {
      const {id,result,error} = JSON.parse(event.data);
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      if (error) request.reject(new Error(error.message));
      else request.resolve(result);
    });
    const cd = (method,params={}) => new Promise((resolve,reject) => {
      const id = ++sequence;
      pending.set(id,{resolve,reject});
      socket.send(JSON.stringify({id,method,params}));
    });
    const evaluate = async (expression) => {
      const {result,exceptionDetails} = await cd('Runtime.evaluate',{expression,returnByValue:true});
      if (exceptionDetails) throw new Error(result.description);
      return result.value;
    };
    const button = label => `[...document.querySelectorAll('button')].find(el=>el.textContent.trim()===${JSON.stringify(label)})`;
    const click = label => evaluate(button(label)+'?.click()');
    const trigger = label => `document.querySelector('button[aria-label="${label}"]')`;
    const option = text => `[...document.querySelectorAll('[role="option"]')].find(el=>el.textContent.includes(${JSON.stringify(text)}))`;
    const key = async name => {
      await cd('Input.dispatchKeyEvent',{type:'keyDown',key:name});
      await cd('Input.dispatchKeyEvent',{type:'keyUp',key:name});
    };
    const open = async label => {
      await until(()=>evaluate('!!'+trigger(label)+' && !'+trigger(label)+'.disabled'),label+' enabled');
      await evaluate(trigger(label)+".scrollIntoView({block:'center'});"+trigger(label)+'.click()');
      await until(()=>evaluate("!!document.querySelector('[role=listbox]')"),label);
    };
    const fits = () => evaluate(`(() => {
      const m=document.querySelector('.mac-dropdown-menu')?.getBoundingClientRect();
      return m && m.left>=0 && m.top>=0 && m.right<=innerWidth && m.bottom<=innerHeight &&
        document.documentElement.scrollWidth<=innerWidth;
    })()`);
    const screenshot = async label => {
      if (!screenshotDir) return;
      fs.mkdirSync(screenshotDir,{recursive:true});
      const {data} = await cd('Page.captureScreenshot',{format:'png'});
      fs.writeFileSync(path.join(screenshotDir,label+'.png'),Buffer.from(data,'base64'));
    };
    const verifyAbout = async () => {
      const section = `document.querySelector(${JSON.stringify(about)})`;
      await until(() => evaluate('!!' + section), 'about section');
      const before = actions.filter(action => action.action === 'patch_config').length;
      const addresses = await evaluate(`[...${section}.querySelectorAll('a')].map(a => a.href)`);
      assert.deepEqual(addresses, aboutUrls);
      assert.ok(await evaluate(`(() => {
        const card = ${section};
        return card.parentElement.lastElementChild === card && !card.closest('details, [hidden]') &&
          card.querySelector('code').textContent === ${JSON.stringify(manifest.version)} &&
          [...card.querySelectorAll('a')].every(link => !link.target || link.target === '_self') &&
          [...card.querySelectorAll('button')].every(button => button.type === 'button') &&
          card.getBoundingClientRect().right <= innerWidth && card.scrollWidth <= card.clientWidth;
      })()`));
      assert.deepEqual(await evaluate('window.aboutClicks'), []);
      for (let i = 0; i < aboutUrls.length; i++) {
        await evaluate(`${section}.querySelectorAll('a')[${i}].focus()`);
        await cd('Input.dispatchKeyEvent', {type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
        await cd('Input.dispatchKeyEvent', {type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
      }
      assert.deepEqual(await evaluate('window.aboutClicks'), aboutUrls);
      assert.ok(await evaluate("location.hostname === '127.0.0.1'"));
      await evaluate(`${section}.querySelector('button[aria-label="复制GitHub 仓库链接"]').click()`);
      await until(async () => await evaluate('window.copiedAboutLink') === publicRepo, 'clipboard success');
      await evaluate(`window.rejectAboutCopy = true; ${section}.querySelector('button[aria-label="复制问题反馈链接"]').click()`);
      await until(() => evaluate(`(() => {
        const input = ${section}.querySelector('input[readonly]');
        return input?.value === ${JSON.stringify(aboutUrls[2])} && document.activeElement === input &&
          input.selectionStart === 0 && input.selectionEnd === input.value.length;
      })()`), 'manual copy fallback');
      assert.equal(actions.filter(action => action.action === 'patch_config').length, before);
    };
    await cd('Page.enable');
    await cd('Page.addScriptToEvaluateOnNewDocument',{source:`window.BroadcastChannel=class extends EventTarget{
      postMessage(message){fetch('/sim-rpc',{method:'POST',body:JSON.stringify(message)}).then(r=>r.json()).then(result=>
        this.dispatchEvent(new MessageEvent('message',{data:{dir:'brain->ui',reqId:message.reqId,...result}})));}};
      window.aboutClicks = [];
      document.addEventListener('click', event => {
        const anchor = event.target.closest(${JSON.stringify(about + ' a')});
        if (!anchor) return;
        event.preventDefault();
        window.aboutClicks.push(anchor.href);
      });
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { async writeText(text) {
        if (window.rejectAboutCopy) throw Error('Clipboard disabled');
        window.copiedAboutLink = text;
      } } });`});
    for (const width of [320,880,1440]) for (const theme of ['light','dark']) {
      snapshot = structuredClone(seed);
      snapshot.config.emotionDecisionModel = {model:'test-model-a',providerId:providerA};
      snapshot.tickets=[{id:'sample-image-ticket',status:'review_pending',summary:'模拟图片待验收',groupName:'合成测试群',
        imageReview:{id:'sample-image-batch',count:2,expiresAt:Date.now()+120000}}];
      snapshot.groups=[{groupId:'1101',groupName:'合成测试群',policy:{mode:'mention'}}];
      snapshot.companion = {
        revision: 1,
        capabilities: {
          oneBotConnection: {available:true,state:'supported',reason:'本机回环已返回登录状态。'},
          ownerPrivate: {available:true,state:'supported',reason:'等待真实私聊。',canVerify:true},
          nativeFace: {available:true,state:'supported',reason:'等待真实 QQ 回执。'},
          remoteRoutes: {available:true,state:'supported',reason:'声明可选，等待执行回执。'},
          oneshotRoutes: {available:false,state:'unavailable',reason:'宿主没有单次选模接口。'},
        },
        integrations: {orca:{available:false,state:'unavailable',reason:'宿主没有 Orca 适配器。'}},
      };
      available = [...directory];
      actions = [];
      const stateDirectory=path.join(profile,'announcement-'+theme+'-'+width);
      const prior=createReleaseAnnouncements(stateDirectory,{current:'1.0.10-dev'});
      prior.open({version:'1.0.10-dev'});
      prior.markRead({version:'1.0.10-dev',entry:'1.0.10-dev'});
      releases=createReleaseAnnouncements(stateDirectory);
      await cd('Emulation.setDeviceMetricsOverride',{width,height:760,deviceScaleFactor:1,mobile:false});
      await cd('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/ui/main-view.html?theme='+theme});
      await until(()=>evaluate('!!'+button('判定轨迹')),'navigation');
      const announcement="document.querySelector('dialog[aria-label=\"插件版本公告\"]')";
      const current=manifest.version;
      await until(()=>evaluate(announcement+'?.open'),'release popup first open after skipped versions');
      assert.ok(await evaluate(announcement+".innerText.includes('本机 "+current+"')"));
      const previous = require('../../releases.json').entries[0].previous;
      assert.ok(await evaluate(announcement+'.innerText.includes('+JSON.stringify('相较 '+previous)+')'));
      assert.ok(await evaluate(`(() => {const r=${announcement}.getBoundingClientRect();
        return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight})()`));
      const currentButton=button(current);
      await click('1.0.7-dev');
      await until(()=>evaluate(announcement+".innerText.includes('独立源码快照未公开')"),'historical release');
      await click('1.0.10-dev');
      assert.ok(await evaluate('!!'+button('已读')));
      await key('Escape');
      await until(()=>evaluate('!'+announcement+'.open'),'announcement closed with Escape');
      assert.ok(await evaluate("document.activeElement.innerText.includes('更新公告') && document.activeElement.innerText.includes('未读')"));
      await cd('Page.reload');
      await until(()=>evaluate(announcement+' && !'+announcement+'.open'),'announcement does not reappear automatically');
      await evaluate("[...document.querySelectorAll('button')].find(el=>el.innerText.includes('更新公告')).click()");
      await until(()=>evaluate(announcement+'?.open'),'announcement manually reopened');
      await evaluate(currentButton+'.click()');
      await click('标为已读');
      await until(()=>evaluate('!!'+button('已读')),'announcement acknowledgement');
      assert.ok(!actions.some(row=>row.action==='diary.list'));
      await click('关闭公告');
      assert.ok(await evaluate("document.activeElement.innerText==='更新公告'"));
      await click('工作台');
      await until(()=>evaluate("document.querySelector('main')?.innerText.includes('伙伴工作台')"),'workbench');
      assert.ok(await evaluate("!document.querySelector('main').innerText.includes('能力状态')"));
      await until(()=>evaluate('!!'+button('预览图片 · 2 张')),'ticket image preview');
      assert.ok(await evaluate(button('验收通过并回群')+'.disabled'));
      await click('预览图片 · 2 张');
      await until(()=>evaluate("document.querySelectorAll('img[alt^=\"验收图片\"]').length===2 && !"+button('验收通过并回群')+'.disabled'),'image batch rendered');
      await evaluate("document.querySelector('button[aria-label=\"查看大图 2\"]').click()");
      await until(()=>evaluate("!!document.querySelector('dialog[open] img[alt=\"验收大图 2\"]')"),'second image zoom');
      await key('Escape');
      await until(()=>evaluate("!document.querySelector('dialog[open]')"),'image zoom closes on Escape');
      assert.ok(await evaluate("document.documentElement.scrollWidth<=innerWidth"));
      assert.equal(await evaluate(`document.querySelector(${JSON.stringify(about)}) === null`), true);
      await evaluate(button('已支持的能力')+'.focus()');
      await cd('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});
      await cd('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
      await until(()=>evaluate("document.querySelector('main h2')?.textContent==='已支持的能力'"),'capability tab');
      assert.equal(await evaluate("document.querySelectorAll('main li').length"),19);
      const row = label => `[...document.querySelectorAll('main li')].find(el=>el.querySelector('h4').textContent===${JSON.stringify(label)}).innerText`;
      assert.match(await evaluate(row('OneBot 连接与登录')),/已支持/u);
      assert.match(await evaluate(row('QQ 自带表情')),/等待真实 QQ 回执。\s+本机回归[\s\S]*暂无实测回执[\s\S]*已支持/u);
      assert.match(await evaluate(row('普通任务跨设备路由')),/已支持/u);
      assert.match(await evaluate(row('QQ 会话跨设备路由')),/尚未提供状态说明/u);
      assert.match(await evaluate(row('快问快答单次选模')),/不可用/u);
      assert.match(await evaluate(row('Orca 调度')),/宿主没有 Orca 适配器。/u);
      assert.ok(await evaluate(`document.documentElement.dataset.theme===${JSON.stringify(theme)} &&
        document.documentElement.scrollWidth<=innerWidth &&
        [...document.querySelectorAll('main li, [aria-label="QQ 通道导航"] button')].every(el=>{
          const r=el.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth;
        })`));
      if (screenshotDir && (width===320 || width===1440)) {
        await until(()=>evaluate("getComputedStyle(document.querySelector('main .animate-view')).opacity==='1'"),'capability transition');
        await screenshot(`capabilities-${theme}-${width}`);
      }
      await click('只读自检');
      await until(()=>actions.some(item=>item.action==='capability.check'),'read-only check');
      await until(()=>evaluate('!!'+button('验证主人私聊')+' && !'+button('验证主人私聊')+'.disabled'),'verification available');
      await click('验证主人私聊');
      await until(()=>evaluate('!!'+button('发送这一条')),'verification consent');
      assert.ok(!actions.some(item=>item.action==='capability.verify_owner'));
      await click('取消');
      await click('验证主人私聊');
      await until(()=>evaluate('!!'+button('发送这一条')),'verification consent reopened');
      await click('发送这一条');
      await until(()=>actions.some(item=>item.action==='capability.verify_owner'),'owner DM confirmation');
      assert.equal(actions.filter(item=>item.action==='capability.verify_owner').length,1);
      await click('生活与印象');
      const people="[...document.querySelectorAll('button')].find(el=>el.textContent.trim().startsWith('熟人印象'))";
      const meter="document.querySelector('[role=meter][aria-label=本群好感度]')";
      await until(()=>evaluate('!!'+people),'memory tabs');
      await evaluate(people+'.click()');
      await until(()=>evaluate(meter+"?.getAttribute('aria-valuenow')==='66'"),'group affinity');
      await evaluate(meter+".closest('button').click()");
      await until(()=>evaluate("['共同梗','纸船船长','相处感受','别给我剧透','彻底遗忘'].every(t=>document.body.innerText.includes(t))"),'scoped preferences');
      assert.equal(await evaluate('!!'+button('纠正口径')),false);
      await evaluate('Promise.all(document.querySelector("[data-mac-sheet]").getAnimations().map(a=>a.finished)).then(()=>true)');
      assert.ok(await evaluate("(() => { const r=document.querySelector('[data-mac-sheet]').getBoundingClientRect();return r.top>=0&&r.bottom<=innerHeight&&r.left>=0&&r.right<=innerWidth })()"));
      assert.ok(await evaluate("document.documentElement.scrollWidth<=innerWidth+1"));
      await screenshot('relationship-'+theme+'-'+width);
      await click('彻底遗忘');
      await until(()=>evaluate('!!'+button('确认彻底遗忘')),'forget requires confirmation');
      await key('Escape');
      await until(()=>evaluate('!'+button('确认彻底遗忘')+' && !!'+button('彻底遗忘')),'cancel only topmost sheet');
      assert.ok(!actions.some(item=>item.action==='memory.forget'));
      await key('Escape');
      await until(()=>evaluate('!'+button('彻底遗忘')),'close relationship details');
      await click('判定轨迹');
      await until(()=>evaluate('!!'+trigger('消息来源')),'trace');
      await open('消息来源');
      assert.ok(await fits());
      if (width===320) await screenshot(`trace-${theme}-${width}`);
      await key('ArrowDown');
      await key('Enter');
      await until(()=>actions.some(row=>row.action==='diagnostics.traces'&&row.payload.source==='private'),'filter private');
      assert.ok(await evaluate('document.activeElement==='+trigger('消息来源')));
      await open('异常类型');
      await key('Escape');
      assert.ok(await evaluate('document.activeElement==='+trigger('异常类型')));
      await until(()=>evaluate('!!'+button('定位最近一轮')),'local diagnostics');
      await click('定位最近一轮');
      await until(()=>actions.some(row=>row.action==='diagnostics.traces'&&!!row.payload.turn),'open diagnostic turn');
      await until(()=>evaluate("document.querySelector('main').innerText.includes('设置修订 7')"),'version-only persona diagnostic');
      assert.ok(await evaluate("document.querySelector('main').innerText.includes('INVALID_REQUEST') && document.querySelector('main').innerText.includes('预留防重记录')"));
      await evaluate("[...document.querySelectorAll('summary')].find(node=>node.textContent.includes('查看脱敏栈帧')).click()");
      assert.ok(await evaluate("document.querySelector('details[open]').innerText.includes('main.js:31:27')"));
      assert.ok(await evaluate("document.documentElement.scrollWidth<=innerWidth"));
      await evaluate("[...document.querySelectorAll('[aria-label=\"QQ 通道导航\"] button')].find(b=>b.textContent.trim().startsWith('群聊')).click()");
      await open('路由用途');
      assert.ok(await fits());
      await evaluate(option('插话与社交判断')+'.click()');
      await click('读取');
      await until(()=>actions.some(row=>row.action==='routes.list'&&row.payload.purpose==='judge'),'read judge route');
      await until(()=>evaluate("document.querySelector('main').innerText.includes('来源未返回')"),'unverified model provider');
      assert.ok(await evaluate("document.documentElement.scrollWidth<=innerWidth"));
      await click('打开群聊历史');
      await open('历史时间范围');
      assert.ok(await fits());
      await evaluate(option('最近七天')+'.click()');
      await click('查原话');
      await until(()=>evaluate("document.querySelector('main').innerText.includes('引用示例')"),'history card');
      await click('看前后文');
      await until(()=>actions.some(row=>row.action==='history.read'&&row.payload.op==='context'),'history ref');
      await until(()=>evaluate("document.querySelector('main').innerText.includes('围绕 样例成员')"),'history context');
      assert.ok(await evaluate("document.documentElement.scrollWidth<=innerWidth"));
      await click('设置');
      await until(()=>evaluate('!!'+button('选择情感分类模型')),'settings');
      const grantSection="document.querySelector('[aria-label=群成员工具授权]')";
      await open('授权群聊');
      assert.ok(await fits());
      await evaluate(option('合成测试群')+'.click()');
      await until(()=>actions.some(item=>item.action==='work_grants.list'),'load scoped grants');
      const member="document.querySelector('[aria-label=\"成员 QQ 号\"]')";
      await until(()=>evaluate('!!'+member),'grant input');
      await evaluate(`${member}.focus()`);
      await cd('Input.insertText',{text:'1401'});
      await click('授予');
      await until(()=>evaluate(grantSection+".innerText.includes('授权已保存')"),'grant saved');
      assert.equal(actions.find(item=>item.action==='work_grants.put').payload.groupId,'1101');
      assert.ok(await evaluate("document.documentElement.scrollWidth<=innerWidth"));
      await click('收回');
      await until(()=>evaluate(grantSection+".innerText.includes('授权已收回')"),'grant revoked');
      await click('选择情感分类模型');
      await until(()=>evaluate('!!'+trigger('情感分类模型')),'catalog');
      await open('情感分类模型');
      assert.ok(await fits());
      assert.ok(await evaluate(`document.querySelector('.mac-dropdown-menu').parentElement===document.body &&
        document.querySelector('.mac-dropdown-list').scrollHeight>document.querySelector('.mac-dropdown-list').clientHeight`));
      assert.ok(await evaluate(`!document.body.innerText.includes('byok-') && !!document.querySelector('.mac-dropdown-list [aria-selected=true] svg')`));
      assert.ok(await evaluate(`(() => {const row=${trigger('情感分类模型')}.closest('.mac-inset-row');
        const a=row.firstElementChild.getBoundingClientRect(),b=row.lastElementChild.getBoundingClientRect();
        return ${width}===320 ? a.bottom<=b.top : a.right<=b.left;})()`));
      if (width===880) await screenshot(`models-${theme}-${width}`);
      await cd('Input.insertText',{text:'示例供应商 账号 2'});
      await until(()=>evaluate('!!'+option('模拟决策')),'provider search');
      assert.equal(await evaluate("document.querySelectorAll('[role=option]').length"),1);
      await key('Enter');
      await evaluate(`[...${trigger('情感分类模型')}.parentElement.querySelectorAll('button')].find(b=>b.textContent==='保存').click()`);
      await until(()=>snapshot.config.emotionDecisionModel.providerId===providerB,'exact source persisted');
      await open('情感分类模型');
      assert.ok(await evaluate(`document.querySelector('.mac-dropdown-list [aria-selected=true]').textContent.includes('模拟决策')`));
      const verticalGap = await evaluate(`(() => {const a=${trigger('情感分类模型')}.getBoundingClientRect();
        const m=document.querySelector('.mac-dropdown-menu').getBoundingClientRect();
        return m.bottom<=a.top ? a.top-m.bottom : m.top-a.bottom;})()`);
      assert.ok(Math.abs(verticalGap-5)<1);
      await cd('Input.dispatchMouseEvent',{type:'mousePressed',x:2,y:2,button:'left',clickCount:1});
      await cd('Input.dispatchMouseEvent',{type:'mouseReleased',x:2,y:2,button:'left',clickCount:1});
      await until(()=>evaluate("!document.querySelector('[role=listbox]')"),'outside dismissal');
      available = directory.filter(row=>row.providerId!==providerB);
      await click('刷新模型目录');
      await until(()=>evaluate("document.body.innerText.includes('所选模型已不在本机目录')"),'missing model');
      await open('情感分类模型');
      assert.ok(await evaluate(option('已不可用')+".getAttribute('aria-disabled')==='true'"));
      await key('Escape');
      await click('清除');
      await until(()=>snapshot.config.emotionDecisionModel===null,'clear');
      await open('默认图片表情包发送');
      await evaluate(option('关闭发送')+'.click()');
      await until(()=>snapshot.config.stickerSendMode==='off','sticker settings');
      assert.equal(await evaluate("document.querySelectorAll('select').length"),0);
      assert.ok(await evaluate('document.documentElement.scrollWidth<=innerWidth'));
      await verifyAbout();
      await cd('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/ui/settings.html?theme='+theme});
      await verifyAbout();
      await until(()=>evaluate('!!'+button('更新公告')),'quick settings announcement entry');
      await click('更新公告');
      await until(()=>evaluate(announcement+'?.open'),'quick settings announcement');
      assert.ok(await evaluate('!!'+button('已读')));
      await click('关闭公告');
      await until(()=>evaluate('!!'+button('保存')+' && !'+button('保存')+'.disabled'),'quick settings save');
      const beforeSave = actions.filter(action => action.action === 'patch_config').length;
      await click('保存');
      await until(()=>actions.filter(action => action.action === 'patch_config').length === beforeSave + 1,'quick settings saved');
      console.log(`${theme} ${width}px capability, settings, links and copy checks passed`);
    }
    await cd('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/ui/main-view.html?theme=dark&tab=capabilities'});
    await until(()=>evaluate("document.querySelector('main h2')?.textContent==='已支持的能力'"),'capability deep link');
  } finally {
    socket?.close();
    if (chrome.pid && chrome.exitCode===null && chrome.signalCode===null) {
      const closed = once(chrome,'exit');
      chrome.kill();
      await closed.catch(()=>{});
    }
  }
}
run().catch(error=>{ console.error(error); process.exitCode=1; }).finally(()=>{
  server.close();
  if (/^qq-dropdown-[a-zA-Z0-9]+$/.test(path.relative(os.tmpdir(),profile))) {
    try { fs.rmSync(profile,{recursive:true,force:true}); } catch {}
  }
});
