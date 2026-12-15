"use strict";
/* ============================================================
   会话方舟 · 正式版界面
   所有数据都来自 window.ark（preload.js），背后是 src/kernel 的备份内核。
   ============================================================ */
const $=(s,r=document)=>r.querySelector(s), $$=(s,r=document)=>[...r.querySelectorAll(s)];
const ARK=window.ark;
const pad=n=>String(n).padStart(2,'0');
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function ago(msSince){if(!(msSince>=0))return'—';const m=Math.round(msSince/6e4);if(m<1)return'刚刚';if(m<60)return m+' 分钟前';const h=Math.round(m/60);if(h<24)return h+' 小时前';const d=Math.round(h/24);if(d<60)return d+' 天前';return Math.round(d/30)+' 个月前';}
const parseTime=s=>s?new Date(s.replace(' ','T')).getTime():0;
function fmtStamp(ms){if(!ms)return'—';const d=new Date(ms);return `${pad(d.getMonth()+1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;}
function bytes(n){n=n||0;const u=['B','KB','MB','GB','TB'];let i=0;while(n>=1024&&i<u.length-1){n/=1024;i++;}return {v:n,u:u[i],dec:i<2?0:i===2?1:2,s:(i<2?n.toFixed(0):n.toFixed(i===2?1:2))+' '+u[i]};}
function parseSize(s){const m=/([\d.]+)\s*(B|KB|MB|GB)/.exec(s||'');if(!m)return 0;return +m[1]*({B:1/1048576,KB:1/1024,MB:1,GB:1024}[m[2]]);} // → MB
function mulberry32(a){return function(){a|=0;a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
const hexA=(hex,a)=>{const n=parseInt(hex.slice(1),16);return `rgba(${n>>16&255},${n>>8&255},${n&255},${a})`};
/** 画布上和动态生成的颜色：深色 / 浅色两套。切换主题时换 PAL（见 setTheme）。 */
const PALS={
  dark:{txt:'#e8fbff',dim:'#7d98ad',faint:'#3c5368',cy:'#3ce8ff',vi:'#a46bff',gr:'#35ffb4',am:'#ffbf4a',pk:'#ff4fb0',ix:'#7d8bff',
    cyr:'60,232,255',lnr:'80,200,255',vir:'164,107,255',blr:'61,125,255',dotr:'140,225,255',amr:'255,191,74',add:'lighter',
    acc:['#3ce8ff','#a46bff','#35ffb4','#ffbf4a','#ff4fb0','#7d8bff','#5cffd6','#ff8a5c','#c8ff5c','#ff5ce1']},
  light:{txt:'#15263a',dim:'#5a6e83',faint:'#a3b2c2',cy:'#0a93bd',vi:'#7a4fe0',gr:'#0e9a6b',am:'#b57905',pk:'#d33b8e',ix:'#4f5bd5',
    cyr:'10,147,189',lnr:'40,110,170',vir:'122,79,224',blr:'47,111,232',dotr:'40,120,180',amr:'181,121,5',add:'source-over',
    acc:['#0a93bd','#7a4fe0','#0e9a6b','#b57905','#d33b8e','#4f5bd5','#0a9e86','#cf5f2a','#5f8f00','#b83aa8']},
};
let LIGHT=document.documentElement.classList.contains('light'),PAL=PALS[LIGHT?'light':'dark'];
const clamp=(v,a=0,b=1)=>Math.max(a,Math.min(b,v));
const ease=k=>k<.5?4*k*k*k:1-Math.pow(-2*k+2,3)/2;
const easeOut=k=>1-Math.pow(1-k,3);
const basename=p=>String(p||'').split(/[\\/]/).filter(Boolean).pop()||'';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const IS_MAC=ARK&&ARK.platform==='darwin';

/** 调用主进程；出错时抛出带 code 的错误。 */
async function call(name,...a){
  if(!ARK)throw Object.assign(new Error('请在会话方舟 App 里打开这个界面。'),{code:'NO_APP'});
  const r=await ARK[name](...a);
  if(!r||!r.ok)throw Object.assign(new Error((r&&r.error&&r.error.message)||'未知错误'),{code:r&&r.error&&r.error.code});
  return r.data;
}

/* ============================================================
   状态：账号编号（α β γ…）和颜色
   ============================================================ */
// 账号的颜色：紫色、绿色留给 Codex、网页导出（星图上），排在最后
const ACC_COL=[0,4,5,7,8,9,6,2,3,1];
let ST=null;          // ark.state() 的结果
let ACC=[];           // 统一后的账号列表
let ACCMAP=new Map(); // "App/账号/组织" → 账号
let CURACC=null;      // 当前账号
let SYNCED=false;

/** 账号编号：第一次见到时排好（不在用的按最后活动从早到晚，当前登录的排最后），存在本机，以后不变。
 *  不能每次重算：同步会把别的账号的会话写进当前账号，按会话的时间算，编号就会跟着变。 */
function accNumbers(list){
  const KEY='ark.accNo',kk=a=>a.app+'/'+a.scope;let saved={};
  try{saved=JSON.parse(localStorage.getItem(KEY)||'{}')||{};}catch{saved={};}
  const used=Object.values(saved).map(Number).filter(n=>n>0);let next=used.length?Math.max(...used)+1:1;
  const fresh=list.filter(a=>!(Number(saved[kk(a)])>0)).sort((a,b)=>(a.current-b.current)||(a.lastMs-b.lastMs)||(kk(a)<kk(b)?-1:1));
  for(const a of fresh)saved[kk(a)]=next++;
  if(fresh.length)try{localStorage.setItem(KEY,JSON.stringify(saved));}catch{}
  const out={};for(const a of list)out[kk(a)]=Number(saved[kk(a)]);return out;
}
function buildAccounts(){
  const m=new Map();
  const key=(app,scope)=>app+'/'+scope;
  for(const a of ST.live.accounts){m.set(key(a.app,a.scope),{app:a.app,scope:a.scope,live:a,backupN:0,lastMs:a.lastActivityMs,current:a.current});}
  for(const f of ST.status.folders){const k=key(f.app,f.scope);const x=m.get(k)||{app:f.app,scope:f.scope,live:null,backupN:0,lastMs:0,current:false};x.backupN=f.sessions;m.set(k,x);}
  // 备份里每个账号最后一次活动的时间
  for(const r of ST.status.sessions)for(const k of r.accounts){const x=m.get(k);if(x&&r.lastActivityMs>x.lastMs&&!x.live)x.lastMs=r.lastActivityMs;}
  // 只在本机出现、0 条会话、也不是当前账号的空文件夹不显示
  const list=[...m.values()].filter(a=>a.current||a.backupN||(a.live&&a.live.sessions));
  const no=accNumbers(list),kk=a=>key(a.app,a.scope);
  list.sort((a,b)=>no[kk(a)]-no[kk(b)]);
  list.forEach(a=>{const n=no[kk(a)];a.k=String(n);a.tag='ACCOUNT '+String(n).padStart(2,'0');a.color=PAL.acc[ACC_COL[(n-1)%ACC_COL.length]];a.key=key(a.app,a.scope);
    a.short=a.scope.split('/')[0].slice(0,8);a.mode=a.app==='Claude'?'':a.app==='Claude-3p'?'第三方模式':a.app;
    a.name='账号 '+n;a.label=a.name+(a.current?'（当前登录）':'');a.n=a.live?a.live.sessions:a.backupN;});
  ACC=list;ACCMAP=new Map(list.map(a=>[a.key,a]));CURACC=list.find(a=>a.current)||null;
}
const accOf=k=>ACCMAP.get(k);
/** Claude 和 Codex 的备份/还原记录合在一起，新的在前。 */
function allHistory(){
  const cx=ST&&ST.codex&&ST.codex.history||[];
  return [...ST.status.history,...cx].sort((a,b)=>parseTime(b.time)-parseTime(a.time));
}
const vaultBytes=()=>ST.status.totalBytes+(ST.codex&&ST.codex.backup?ST.codex.backup.bytes:0);

/* ============================================================
   缩放：按 1600×848 设计，等比缩放到窗口
   ============================================================ */
const LW=1600, LH=848; let SCALE=1;
function fit(){
  const top=52, vw=innerWidth, vh=innerHeight-top;
  SCALE=Math.min(vw/LW, vh/LH);
  const st=$('#stage');
  st.style.width=(vw/SCALE)+'px'; st.style.height=(vh/SCALE)+'px';
  st.style.transform=`scale(${SCALE})`;
  BG.resize();
}
function fitCanvas(o){
  const cv=o.cv, w=cv.clientWidth, h=cv.clientHeight;
  if(!w||!h) return false;
  const k=SCALE*(window.devicePixelRatio||1);
  const W=Math.round(w*k), H=Math.round(h*k);
  if(cv.width!==W||cv.height!==H||o.w!==w||o.h!==h){cv.width=W;cv.height=H;o.w=w;o.h=h;o.layout&&o.layout();}
  o.ctx.setTransform(k,0,0,k,0,0);
  return true;
}
const SPRC=new Map();
function sprite(color,r=16){
  if(SPRC.has(color+r))return SPRC.get(color+r);
  const c=document.createElement('canvas');c.width=c.height=r*2;
  const g=c.getContext('2d'),gr=g.createRadialGradient(r,r,0,r,r,r);
  gr.addColorStop(0,'#ffffff');gr.addColorStop(.16,color);gr.addColorStop(.42,hexA(color,.32));gr.addColorStop(1,hexA(color,0));
  g.fillStyle=gr;g.fillRect(0,0,r*2,r*2);SPRC.set(color+r,c);return c;
}
let SPR;
function mkSpr(){SPR={c:sprite(PAL.cy),v:sprite(PAL.vi),g:sprite(PAL.gr),w:sprite(PAL.txt),a:sprite(PAL.am),p:sprite(PAL.pk)};}
mkSpr();
const FONT=getComputedStyle(document.body).fontFamily;
const MONO='SF Mono, Menlo, Consolas, monospace';

/* ============================================================
   音效（WebAudio 合成，不加载任何文件）
   ============================================================ */
const SFX={ctx:null,on:true,
  init(){try{if(!this.ctx)this.ctx=new (window.AudioContext||window.webkitAudioContext)();if(this.ctx.state==='suspended')this.ctx.resume();}catch(e){}},
  tone(f,d,type='sine',v=.04,f2=0,delay=0){if(!this.on||!this.ctx)return;const c=this.ctx,t=c.currentTime+delay,o=c.createOscillator(),g=c.createGain();
    o.type=type;o.frequency.setValueAtTime(f,t);if(f2)o.frequency.exponentialRampToValueAtTime(f2,t+d);
    g.gain.setValueAtTime(0,t);g.gain.linearRampToValueAtTime(v,t+.008);g.gain.exponentialRampToValueAtTime(.0001,t+d);
    o.connect(g).connect(c.destination);o.start(t);o.stop(t+d+.02);},
  noise(d=.5,v=.05,from=400,to=3000){if(!this.on||!this.ctx)return;const c=this.ctx,t=c.currentTime,len=c.sampleRate*d,b=c.createBuffer(1,len,c.sampleRate),a=b.getChannelData(0);
    for(let i=0;i<len;i++)a[i]=Math.random()*2-1;const s=c.createBufferSource();s.buffer=b;const f=c.createBiquadFilter();f.type='bandpass';f.Q.value=2.5;
    f.frequency.setValueAtTime(from,t);f.frequency.exponentialRampToValueAtTime(to,t+d);const g=c.createGain();g.gain.setValueAtTime(0,t);g.gain.linearRampToValueAtTime(v,t+d*.3);g.gain.exponentialRampToValueAtTime(.0001,t+d);
    s.connect(f).connect(g).connect(c.destination);s.start(t);},
  tick(){this.tone(2200,.04,'square',.012)},
  blip(){this.tone(1320,.09,'sine',.035,1760)},
  ok(){this.tone(880,.18,'sine',.05);this.tone(1320,.28,'sine',.045,0,.09);this.tone(1760,.4,'triangle',.03,0,.18)},
  warn(){this.tone(440,.16,'triangle',.05);this.tone(330,.26,'triangle',.045,0,.12)},
  whoosh(){this.noise(.7,.06,300,4200)},
  engage(){this.tone(110,.7,'sawtooth',.03,440);this.noise(.9,.05,200,2400)},
  data(){this.tone(2600+Math.random()*900,.025,'square',.006)},
};
addEventListener('pointerdown',()=>SFX.init(),{capture:true});
addEventListener('keydown',()=>SFX.init(),{capture:true});
function setSfx(on,save=true){SFX.on=on;$('#sfxBtn').classList.toggle('on',on);$('#sfxBtn').textContent=on?'♪ 音效 开':'♪ 音效 关';$('#sfxSw').classList.toggle('on',on);if(save)call('setPref','sfx',on).catch(()=>{});}
$('#sfxBtn').onclick=()=>setSfx(!SFX.on);
$('#sfxSw').onclick=()=>setSfx(!SFX.on);

/* ============================================================
   系统提示 / 对话框
   ============================================================ */
function toast(title,msg,type='info',ms=4200){
  const el=document.createElement('div');el.className='toast '+type;
  const ic={info:'i',ok:'✓',warn:'!'}[type];
  el.innerHTML=`<div class="ti">${ic}</div><div><b>${esc(title)}</b><span>${esc(msg)}</span></div><i class="tl" style="animation-duration:${ms}ms"></i>`;
  const box=$('#toasts');box.prepend(el);
  while(box.children.length>4)box.lastChild.remove();
  type==='ok'?SFX.ok():type==='warn'?SFX.warn():SFX.blip();
  setTimeout(()=>{el.classList.add('out');setTimeout(()=>el.remove(),420)},ms);
}
/** 对话框：buttons=[{label,primary,value}]；返回被点的 value（Esc = null）。
 *  同一时间只有一个：还开着一个时又要开新的，先把旧的当成「取消」（null）结束，旧的那边的流程才不会一直等着、卡住。
 *  调用后马上读 MODAL 就是这个对话框自己的句柄；要自己关的（等 App 关掉、配对倒计时）用句柄关，不要关「当前」的。 */
let MODAL=null;
function modal(title,sub,html,buttons,opt={}){
  if(MODAL)MODAL.close();
  return new Promise(res=>{
    const me={};let fin=false;
    const done=v=>{if(fin)return;fin=true;if(MODAL===me){$('#modal').classList.remove('on');MODAL=null;}res(v);};
    const btns=b=>b.map((x,i)=>`<button class="btn${x.primary?' primary':''}" data-i="${i}">${esc(x.label)}</button>`).join('');
    const bind=bs=>$$('#mA button').forEach(el=>el.onclick=()=>done(bs[+el.dataset.i].value));
    me.close=()=>done(null);
    me.set=h=>{if(MODAL===me)$('#mB').innerHTML=h;};
    me.buttons=b=>{if(MODAL!==me)return;$('#mA').innerHTML=btns(b);bind(b);};
    $('#modal .mdl').className='panel mdl'+(opt.cls?' '+opt.cls:'');
    $('#modal').onclick=opt.dismiss?(e=>{if(e.target===$('#modal'))me.close();}):null;
    $('#mT').textContent=title;$('#mS').textContent=sub||'';$('#mB').innerHTML=html;
    $('#mA').innerHTML=btns(buttons);
    $('#modal').classList.add('on');SFX.blip();
    MODAL=me;
    bind(buttons);
  });
}
/** 设置 → 关于：复制微信号；「赞助开发者」弹出赞赏码，点「关闭」、按 Esc 或点外面空白处都会关。 */
let ABOUT_BOUND=false;
function bindAbout(){
  if(ABOUT_BOUND)return;ABOUT_BOUND=true;
  $('#wxCopy').onclick=()=>{const t=$('#wxId').textContent.trim();
    navigator.clipboard.writeText(t).then(()=>toast('已复制',`微信号 ${t} 已经复制，到微信里搜索添加就行。`,'ok',3000),()=>toast('没复制成功',`微信号是 ${t}，可以手动输入。`,'warn',5000));};
  $('#donateBtn').onclick=()=>modal('赞助开发者','SUPPORT',
    `<div class="donate-b"><img src="donate.jpg" alt="赞赏码"><p>微信扫一扫，自愿赞助，金额随意。感谢支持！</p></div>`,
    [{label:'关闭',primary:true,value:null}],{cls:'donate',dismiss:true});
}
/** 同一时间只做一件大事（全部备份、全部同步、同步到这台、局域网收发）：前一件还没做完又点了别的，只提示、不开始，
 *  免得两件事的对话框互相顶掉、按钮和状态卡住。 */
let UIOP=null;
async function op(name,fn){
  if(UIOP){toast('请稍等',`「${UIOP}」还没做完，做完再点。`,'info',4000);return;}
  UIOP=name;
  try{return await fn();}finally{UIOP=null;}
}
/** 等 Claude 完全退出。返回 true = 已退出，false = 用户取消。 */
async function waitClaudeQuit(what){
  if(!(await call('claudeRunning')))return true;
  const quitKey=IS_MAC?'按 ⌘Q，或点屏幕最上面菜单栏的「Claude → 退出 Claude」':'在屏幕右下角托盘的 Claude 图标上点右键，选「退出」';
  let cancelled=false;
  const p=modal('请先关掉 Claude App','WAITING',
    `<p>${esc(what)}之前，要先把 <b>Claude 桌面 App 整个关掉</b>：${quitKey}。</p>
     <p>这只是关掉程序，<b>不是退出登录</b>，下次打开还是你的账号。只点窗口的关闭按钮不够，App 还会在后台开着。</p>
     <p>Claude 开着的时候，关掉那一刻会用它内存里的列表覆盖文件，现在写进去会被盖掉。所以它关掉之前，这里什么都不写。</p>
     <div class="wait"><i class="spin"></i>正在等 Claude 关掉，关掉后自动继续。点「取消」就什么都不写。</div>`,
    [{label:'取消',value:'cancel'}]).then(v=>{cancelled=true;return v;});
  const me=MODAL;
  while(!cancelled){await sleep(1200);if(cancelled)break;if(!(await call('claudeRunning'))){if(cancelled)break;me.close();await sleep(400);return true;}}
  await p;return false;
}

/* ============================================================
   背景粒子网络
   ============================================================ */
const BG={cv:$('#bg'),on:true,pts:[],
  resize(){const d=window.devicePixelRatio||1;this.w=innerWidth;this.h=innerHeight;this.cv.width=this.w*d;this.cv.height=this.h*d;this.ctx=this.cv.getContext('2d');this.ctx.setTransform(d,0,0,d,0,0);
    if(!this.pts.length){const r=mulberry32(3);for(let i=0;i<110;i++)this.pts.push({x:r()*this.w,y:r()*this.h,vx:(r()-.5)*.18,vy:(r()-.5)*.18,z:.3+r()*.7});}},
  frame(){const c=this.ctx;if(!c)return;c.clearRect(0,0,this.w,this.h);if(!this.on)return;
    const p=this.pts;for(const a of p){a.x+=a.vx*a.z;a.y+=a.vy*a.z;if(a.x<0)a.x+=this.w;if(a.x>this.w)a.x-=this.w;if(a.y<0)a.y+=this.h;if(a.y>this.h)a.y-=this.h;}
    c.lineWidth=.6;
    for(let i=0;i<p.length;i++)for(let j=i+1;j<p.length;j++){const dx=p[i].x-p[j].x,dy=p[i].y-p[j].y,d=dx*dx+dy*dy;if(d<15000){c.strokeStyle=`rgba(${PAL.cyr},${(1-d/15000)*.09})`;c.beginPath();c.moveTo(p[i].x,p[i].y);c.lineTo(p[j].x,p[j].y);c.stroke();}}
    for(const a of p){c.fillStyle=`rgba(${PAL.dotr},${.18+a.z*.35})`;c.beginPath();c.arc(a.x,a.y,a.z*1.3,0,7);c.fill();}
  }};
function setBg(on,save=true){BG.on=on;$('#bgSw').classList.toggle('on',on);if(save)call('setPref','particles',on).catch(()=>{});}
$('#bgSw').onclick=()=>setBg(!BG.on);
/* ---------- 配色：深色 / 浅色 / 跟随系统（设置里选；主进程算出实际用哪套再告诉这里） ---------- */
let THEME_PREF='dark';
function setTheme(t,pref){
  if(pref){THEME_PREF=pref;themeSeg();}
  const light=t==='light';
  document.documentElement.classList.toggle('light',light);
  if(light===LIGHT)return;
  LIGHT=light;PAL=PALS[light?'light':'dark'];mkSpr();
  if(ST){buildAccounts();renderChrome();if(VIEWS[CUR]&&VIEWS[CUR].enter&&CUR!=='sync')VIEWS[CUR].enter();}
}
function themeSeg(){$$('#themeSeg button').forEach(b=>b.classList.toggle('on',b.dataset.t===THEME_PREF));}
$$('#themeSeg button').forEach(b=>b.onclick=()=>{
  THEME_PREF=b.dataset.t;themeSeg();SFX.tick();
  call('setPref','theme',THEME_PREF).catch(e=>toast('没能换配色',e.message,'warn',5000));
});
if(ARK&&ARK.onTheme)ARK.onTheme(setTheme);
let BOOT_ANIM=true;
$('#bootSw').onclick=()=>{BOOT_ANIM=!BOOT_ANIM;$('#bootSw').classList.toggle('on',BOOT_ANIM);SFX.tick();call('setPref','bootAnim',BOOT_ANIM).catch(()=>{});};

/* ============================================================
   数字滚动 / 迷你折线
   ============================================================ */
function countUp(el,to,dur=1400,dec=0){const s=performance.now();
  (function f(n){const k=clamp((n-s)/dur),v=to*easeOut(k);el.textContent=dec?v.toFixed(dec):Math.round(v).toLocaleString('en-US');if(k<1)requestAnimationFrame(f)})(s);}
function spark(svg,vals,seed){
  let pts;
  if(vals&&vals.length>=2){const mx=Math.max(...vals),mn=Math.min(...vals),n=vals.length;pts=vals.map((v,i)=>[i/(n-1)*112,40-(.1+.82*(mx===mn?.5:(v-mn)/(mx-mn)))*36]);}
  else{const r=mulberry32(seed),n=18;pts=[];let v=.5;for(let i=0;i<n;i++){v=clamp(v+(r()-.42)*.18,.3,.7);pts.push([i/(n-1)*112,40-v*36]);}}
  const n=pts.length,d=pts.map((p,i)=>(i?'L':'M')+p[0].toFixed(1)+' '+p[1].toFixed(1)).join(' ');
  svg.setAttribute('viewBox','0 0 112 40');
  svg.innerHTML=`<defs><linearGradient id="sp${seed}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3ce8ff" stop-opacity=".35"/><stop offset="1" stop-color="#3ce8ff" stop-opacity="0"/></linearGradient></defs>
  <path d="${d} L112 40 L0 40 Z" fill="url(#sp${seed})"/><path d="${d}" fill="none" stroke="#3ce8ff" stroke-width="1.4" style="filter:drop-shadow(0 0 3px #3ce8ff)"/>
  <circle cx="${pts[n-1][0]}" cy="${pts[n-1][1]}" r="2.4" fill="#fff"/>`;}

/* ============================================================
   导航
   ============================================================ */
let CUR='overview';
const VIEWS={};
function go(v){
  if(!$('#v-'+v))return;
  if(v!==CUR){SFX.tick();SFX.whoosh();}
  $$('#nav a').forEach(a=>a.classList.toggle('on',a.dataset.v===v));
  $$('.view').forEach(s=>s.classList.remove('on'));
  const el=$('#v-'+v);void el.offsetWidth;el.classList.add('on');
  CUR=v;VIEWS[v]&&VIEWS[v].enter&&VIEWS[v].enter();
}
$$('#nav a').forEach(a=>a.onclick=()=>go(a.dataset.v));
$$('[data-go]').forEach(b=>b.onclick=()=>go(b.dataset.go));

/* ============================================================
   载入 / 刷新状态
   ============================================================ */
async function refresh(){
  ST=await call('state');
  buildAccounts();
  SYNCED=!!(ST.sync&&ST.sync.nothingToDo);
  renderChrome();
  if(VIEWS[CUR]&&VIEWS[CUR].enter&&CUR!=='sync')VIEWS[CUR].enter();
  return ST;
}
function renderChrome(){
  const s=ST.status,sz=bytes(vaultBytes()),cxb=ST.codex&&ST.codex.backup;
  $('#pillVault').innerHTML=s.sessions.length||s.history.length||cxb?`<i class="dot pulse"></i>备份库 <b>已连接</b> · ${sz.s}`:`<i class="dot amber"></i>备份库 <b>尚未备份</b>`;
  if(CURACC){
    const st=ST.sync?(SYNCED?'已同步':'待同步'):'';
    $('#pillAcc').innerHTML=`<i class="dot${SYNCED||!ST.sync?'':' amber'}"></i>Claude 当前登录 <b>${CURACC.name}</b>${st?' · '+st:''}`;
  }else $('#pillAcc').innerHTML=`<i class="dot amber"></i>Claude 当前登录 <b>未检测到</b>`;
  const b=$('#syncBadge');
  if(ST.sync){b.style.display='';b.textContent=SYNCED?'已同步':'待同步';b.classList.toggle('ok',SYNCED);}else b.style.display='none';
  const cr=cxRelay(),cb=$('#cxBadge');
  if(cr.badge){cb.style.display='';cb.textContent=cr.badge;cb.classList.toggle('ok',cr.cls==='ok');}else cb.style.display='none';
  if(CUR==='codex')renderCodex();
  $('#sideSize').textContent=sz.s;
  $('#sideBar').style.width=Math.min(100,8+Math.log10(1+s.totalBytes/1048576)*28)+'%';
  $('#sideN').textContent=s.sessions.length+' 条';
  $('#sideInteg').textContent=s.sessions.length?Math.round(s.withTranscript/s.sessions.length*100)+'%':'—';
  const lb=s.history.find(e=>e.kind==='backup');
  $('#sideLast').textContent=lb?ago(Date.now()-parseTime(lb.time)):'从未';
  $('#devName').textContent=ST.device.name;
  $('#devOs').textContent=(ST.device.os+' · '+ST.device.arch).toUpperCase();
  $('#verS').textContent='SESSION ARK v'+ST.version+(ST.sandbox?' · 沙盒':'');
  $('#bootVer').textContent='SESSION ARK · v'+ST.version;
  $('#stL').innerHTML=s.sessions.length?`<i class="dot pulse"></i>备份库已连接`:`<i class="dot amber"></i>还没有备份`;
  const tk=[];
  tk.push(`<em>●</em> 备份库 · ${s.sessions.length} 条会话 · ${sz.s}`);
  if(lb)tk.push(`<em>●</em> 最近一次备份 ${ago(Date.now()-parseTime(lb.time))}`);
  if(ST.sync&&!SYNCED)tk.push(`<em>●</em> 当前账号有 ${ST.sync.newRecords+ST.sync.updatedRecords} 条会话可以同步`);
  if(cxb)tk.push(`<em>●</em> Codex · ${cxb.visible} 条会话 · 来自 ${esc(cxb.machine.name)} · ${ago(Date.now()-parseTime(cxb.time))}`);
  if(ST.vault.claudeMd)tk.push('<em>●</em> 全局规则 CLAUDE.md 已纳入备份');
  tk.push(`<em>●</em> Claude 聊天保留期 ${ST.retention.days} 天${ST.retention.isDefault?'（默认）':''}`);
  tk.push('<em>●</em> 恢复前原文件自动存档 · 可随时撤销');
  $('#ticker').innerHTML=tk.map(x=>`<span>${x}</span>`).join('');
  // 设置页
  $('#dataDir').innerHTML=`<bdi dir="ltr">${esc(ST.prefs.dataDir)}</bdi>`;$('#dataDir').title=ST.prefs.dataDir;
  $('#keepV').textContent=ST.retention.days+' 天'+(ST.retention.isDefault?'（默认）':'');
  $('#howV').textContent=ST.live.current?`${ST.live.current.app} · ${ST.live.current.scope.split('/')[0].slice(0,8)}`:'未检测到';
  $('#howS').textContent=ST.live.current?'判断依据：'+ST.live.current.how:'这台电脑上还没有登录过 Claude，或者还没在「Code」栏开过会话';
  $('#verV').textContent='v'+ST.version;
  bindAbout();
}

/* ============================================================
   01 总览
   ============================================================ */
const MAP={cv:$('#cv-map'),ctx:$('#cv-map').getContext('2d')};
MAP.layout=function(){};
const OV={busy:false,webAt:0};
/** 星图上 Codex、网页导出这两个点（Claude 的每个账号各是一个点）。 */
function mapApps(){
  const out=[];
  if(ST&&ST.codex&&!ST.codex.error){
    const c=ST.codex,b=c.backup,y=c.sync||{toHere:0,toVault:0},nm=(y.machines||[]).length||(b?1:0);
    const n=b?b.visible:(c.live.exists?c.live.visible:0);
    let line,pending=false;
    if(!b&&!c.live.exists)line='这台没有 Codex 的会话';
    else if(!b){line='还没备份';pending=true;}
    else if(b.incomplete){line='上次备份没做完 · 再备份一次';pending=true;}
    else if(y.vanished){line=`这台一下少了 ${y.vanished} 条 · 等你确认`;pending=true;}
    else if(y.toHere){line=`可同步到这台 +${y.toHere} 条`;pending=true;}
    else if(y.toVault){line=`这台有 ${y.toVault} 条新内容待备份`;pending=true;}
    else line=`已同步 · ${ago(Date.now()-parseTime(b.time))}备份`;
    out.push({kind:'codex',k:'>_',name:'Codex',color:PAL.vi,n,inVault:!!b,pending,sub:`CODEX · ${n} 条会话${nm?` · ${nm} 台电脑`:''}`,line});
  }
  const L=WE.list||[],gpt=L.filter(r=>r.site==='chatgpt').length;
  out.push({kind:'web',k:'',name:'网页导出',color:PAL.gr,n:L.length,inVault:L.length>0,pending:false,
    sub:`SHARE LINK · ${L.length} 条`,line:L.length?`ChatGPT ${gpt} · Claude ${L.length-gpt} · 只存档，不还原`:'还没导出过分享链接'});
  return out;
}
/** 点的位置：别的 Claude 账号在上面一排；下面一排是 Codex、当前登录的 Claude 账号、网页导出。 */
function mapNodes(w,h){
  const others=ACC.filter(a=>!a.current).slice(-6),n=others.length,N=[];
  others.forEach((a,i)=>{const f=n===1?.5:i/(n-1);const x=w*(.17+.66*f),y=h*(.2+Math.abs(f-.5)*.1)-(n>2?Math.sin(f*Math.PI)*h*.04:0);N.push({a,x,y});});
  const by=h*.74,apps=mapApps(),cx=apps.find(a=>a.kind==='codex'),we=apps.find(a=>a.kind==='web');
  if(CURACC)N.push({a:CURACC,x:w*.5,y:by,below:true});
  if(cx)N.push({a:cx,x:w*.16,y:by,below:true});
  if(we)N.push({a:we,x:w*.84,y:by,below:true});
  return N;
}
/** 网页导出那个点中间画个小地球。 */
function globe(c,x,y,col){
  c.save();c.strokeStyle=col;c.lineWidth=1.4;
  c.beginPath();c.arc(x,y,8.5,0,7);c.stroke();
  c.beginPath();c.ellipse(x,y,3.8,8.5,0,0,7);c.stroke();
  c.beginPath();c.moveTo(x-8.5,y);c.lineTo(x+8.5,y);c.stroke();
  c.restore();
}
function drawMap(t){
  if(!fitCanvas(MAP))return;const c=MAP.ctx,w=MAP.w,h=MAP.h;c.clearRect(0,0,w,h);
  const cx=w*.5,cy=h*.47;
  c.lineWidth=1;
  for(const r of [70,130,190,250,310]){c.strokeStyle=`rgba(${PAL.lnr},.07)`;c.beginPath();c.arc(cx,cy,r,0,7);c.stroke();}
  for(let i=0;i<12;i++){const a=i/12*Math.PI*2;c.strokeStyle=`rgba(${PAL.lnr},.045)`;c.beginPath();c.moveTo(cx+Math.cos(a)*60,cy+Math.sin(a)*60);c.lineTo(cx+Math.cos(a)*330,cy+Math.sin(a)*330);c.stroke();}
  const sa=t*.6;const gr=c.createConicGradient?c.createConicGradient(sa,cx,cy):null;
  if(gr){gr.addColorStop(0,`rgba(${PAL.cyr},.2)`);gr.addColorStop(.004,`rgba(${PAL.cyr},0)`);gr.addColorStop(.86,`rgba(${PAL.cyr},0)`);gr.addColorStop(1,`rgba(${PAL.cyr},.2)`);
    c.fillStyle=gr;c.beginPath();c.arc(cx,cy,310,0,7);c.fill();
    c.strokeStyle=`rgba(${PAL.cyr},.45)`;c.lineWidth=1;c.beginPath();c.moveTo(cx,cy);c.lineTo(cx+Math.cos(sa)*310,cy+Math.sin(sa)*310);c.stroke();}
  if(!ST)return;
  const N=mapNodes(w,h);
  N.forEach((nd,i)=>{
    const a=nd.a,app=a.kind,cur=!app&&a.current,pending=app?a.pending:cur&&ST.sync&&!SYNCED,inVault=app?a.inVault:a.backupN>0;
    c.strokeStyle=hexA(pending?PAL.am:a.color,inVault||cur?.28:.12);c.lineWidth=1.2;if(pending||!inVault)c.setLineDash([5,7]);
    c.beginPath();c.moveTo(nd.x,nd.y);c.lineTo(cx,cy);c.stroke();c.setLineDash([]);
    if(!pending&&(inVault||cur)){const spr=sprite(a.color);for(let k=0;k<5;k++){let f=((t*.35+k/5+i*.13)%1);if(cur)f=1-f;
      const x=nd.x+(cx-nd.x)*f,y=nd.y+(cy-nd.y)*f;c.globalCompositeOperation=PAL.add;c.drawImage(spr,x-7,y-7,14,14);c.globalCompositeOperation='source-over';}}
  });
  c.save();c.translate(cx,cy);
  const pr=1+Math.sin(t*2)*.04;
  const g2=c.createRadialGradient(0,0,0,0,0,70);g2.addColorStop(0,`rgba(${PAL.cyr},.45)`);g2.addColorStop(.5,`rgba(${PAL.blr},.12)`);g2.addColorStop(1,`rgba(${PAL.blr},0)`);
  c.fillStyle=g2;c.beginPath();c.arc(0,0,70*pr,0,7);c.fill();
  c.strokeStyle=`rgba(${PAL.cyr},.85)`;c.lineWidth=1.5;c.beginPath();c.arc(0,0,34,0,7);c.stroke();
  c.rotate(t*.5);c.strokeStyle=`rgba(${PAL.cyr},.55)`;c.setLineDash([3,6]);c.beginPath();c.arc(0,0,48,0,7);c.stroke();
  c.rotate(-t*1.1);c.strokeStyle=`rgba(${PAL.vir},.7)`;c.lineWidth=2;c.setLineDash([60,30,8,30]);c.beginPath();c.arc(0,0,58,0,7);c.stroke();c.setLineDash([]);
  c.restore();
  const total=ST.status.sessions.length+(ST.codex&&ST.codex.backup?ST.codex.backup.visible||0:0)+(WE.list||[]).length;
  c.fillStyle=PAL.txt;c.font='600 15px '+FONT;c.textAlign='center';c.fillText('备份库',cx,cy-2);
  c.fillStyle=PAL.cy;c.font='500 10px '+FONT;c.fillText(`${total} 条会话`,cx,cy+15);
  N.forEach((nd,i)=>{
    const a=nd.a,app=a.kind,col=a.color,x=nd.x,y=nd.y,spr=sprite(col);
    c.save();c.translate(x,y);
    const gg=c.createRadialGradient(0,0,0,0,0,46);gg.addColorStop(0,hexA(col,.42));gg.addColorStop(1,hexA(col,0));c.fillStyle=gg;c.beginPath();c.arc(0,0,46,0,7);c.fill();
    c.strokeStyle=col;c.lineWidth=1.6;
    if(app){c.beginPath();for(let k=0;k<=6;k++){const an=k/6*Math.PI*2+Math.PI/6;k?c.lineTo(Math.cos(an)*23,Math.sin(an)*23):c.moveTo(Math.cos(an)*23,Math.sin(an)*23);}c.stroke();} // App 是六边形，账号是圆
    else{c.beginPath();c.arc(0,0,22,0,7);c.stroke();}
    c.rotate(t*(i%2?-.7:.7));c.strokeStyle=hexA(col,.6);c.lineWidth=1;
    for(let k=0;k<24;k++){const an=k/24*Math.PI*2,r1=29,r2=k%6?32:36;c.beginPath();c.moveTo(Math.cos(an)*r1,Math.sin(an)*r1);c.lineTo(Math.cos(an)*r2,Math.sin(an)*r2);c.stroke();}
    c.restore();
    const dots=Math.min(30,Math.max(1,Math.ceil((a.n||0)/4)));
    c.globalCompositeOperation=PAL.add;
    for(let k=0;k<dots;k++){const an=k/dots*Math.PI*2+t*(.35+i*.08),r=44+(k%3)*5;c.drawImage(spr,x+Math.cos(an)*r-5,y+Math.sin(an)*r*.85-5,10,10);}
    c.globalCompositeOperation='source-over';
    if(app==='web')globe(c,x,y,col);
    else{c.fillStyle=col;c.font=(app?'600 14px ':'600 18px ')+MONO;c.textAlign='center';c.fillText(a.k,x,y+6);}
    const title=app?a.name:`Claude ${a.name}${a.current?'（当前登录）':''}${a.mode?' · '+a.mode:''}`;
    const sub=app?a.sub:`CLAUDE · ID ${a.short} · ${a.n} 条会话`;
    let line=a.line;
    if(!app){
      if(a.current)line=!ST.sync?'Claude 现在登录的就是这个账号':SYNCED?'已同步 · 备份库里的都在这个账号里了':`可同步到这个账号 +${ST.sync.newRecords+ST.sync.updatedRecords} 条`;
      else line=a.backupN?`已备份 ${a.backupN} 条 · 最后活动 ${ago(Date.now()-a.lastMs)}`:'还没备份';
    }
    if(nd.below){
      c.textAlign='center';
      c.fillStyle=PAL.txt;c.font='600 14px '+FONT;c.fillText(title,x,y+66);
      c.fillStyle=hexA(col,.9);c.font='500 10px '+MONO;c.fillText(sub,x,y+84);
      c.fillStyle=PAL.dim;c.font='11px '+FONT;c.fillText(line,x,y+100);
    }else{
      const right=x>cx+10,lx=right?x-72:x+72,ly=y-14;
      c.textAlign=right?'right':'left';
      c.fillStyle=PAL.txt;c.font='600 14px '+FONT;c.fillText(title,lx,ly);
      c.fillStyle=hexA(col,.9);c.font='500 10px '+MONO;c.fillText(sub,lx,ly+18);
      c.fillStyle=PAL.dim;c.font='11px '+FONT;c.fillText(line,lx,ly+35);
    }
  });
  if(!ACC.length){c.fillStyle=PAL.dim;c.font='13px '+FONT;c.textAlign='center';c.fillText('这台电脑上还没有发现 Claude 的账号和会话',cx,h*.16);}
}
function renderRecent(){
  const items=[];
  if(ST.sync&&!SYNCED&&CURACC)items.push([PAL.am,`Claude ${CURACC.name}（当前登录）可以同步`,`备份里有 ${ST.sync.newRecords} 条新会话、${ST.sync.updatedRecords} 条更新，点「全部同步到这台」`,0]);
  const cr=cxRelay();
  if(cr.k==='vanished')items.push([PAL.am,'Codex 一下少了很多会话',`这台比上次备份少了 ${ST.codex.sync.vanished} 条（备份库里都在），点「全部同步到这台」时会问你要不要加回来`,0]);
  if(cr.k==='pending'||cr.k==='both')items.push([PAL.am,'Codex 可以同步',`备份里有 ${ST.codex.sync.toHere} 条会话这台没有或更新`,0]);
  const ev=[];
  for(const e of allHistory().slice(0,8)){const t=Date.now()-parseTime(e.time);
    if(e.app==='codex'){
      if(e.kind==='backup')ev.push([PAL.vi,'Codex 备份完成',`${e.machine} · 更新 ${e.files} 个文件 · ${e.size} · ${e.sessions} 条会话`,t]);
      else ev.push([e.undone?PAL.dim:PAL.vi,(e.undone?'已撤销 · ':'')+'Codex 同步到 '+e.machine,`换上 ${e.placed} 项 · 原来的 ${e.moved} 项已存到一边`,t]);
      continue;}
    if(e.kind==='backup')ev.push([PAL.cy,'Claude 备份完成',`新增/更新 ${e.files} 个文件 · ${e.size} · 共 ${e.sessions} 条会话`,t]);
    else ev.push([e.undone?PAL.dim:PAL.gr,(e.undone?'已撤销 · ':'')+'Claude 同步到 '+accLabel(e.target),`新建 ${e.added} 个文件 · 替换 ${e.replaced} 个`,t]);}
  for(const r of (WE.list||[]).slice(0,6))if(r.exportedAt)ev.push([PAL.gr,'网页导出 · '+(r.title||'未命名'),`${r.site==='chatgpt'?'ChatGPT':'Claude'} 分享链接 · ${r.messages} 条消息`,Date.now()-r.exportedAt]);
  ev.sort((a,b)=>a[3]-b[3]);items.push(...ev);
  $('#recent').innerHTML=items.slice(0,5).map(([c,b,s,t])=>`<div class="ritem"><i style="color:${c}"></i><div><b>${esc(b)}</b><span>${esc(s)}</span></div><time>${ago(t)}</time></div>`).join('')
    ||'<div class="empty">还没有任何记录。<br>点右上角「全部备份」开始第一次备份。</div>';
}
function accLabel(target){const a=accOf(target);return a?a.label:String(target||'').split('/').slice(1,2).map(x=>x.slice(0,8)).join('');}
function setIntegrity(anim=true){
  const s=ST.status,v=ST.vault,n=s.sessions.length,pct=n?Math.round(s.withTranscript/n*100):0;
  if(anim){
    const arc=$('#integArc');arc.style.transition='none';arc.style.strokeDashoffset=339.3;void arc.getBBox();
    requestAnimationFrame(()=>{arc.style.transition='stroke-dashoffset 1.6s cubic-bezier(.2,.8,.2,1)';arc.style.strokeDashoffset=339.3*(1-pct/100);});
    countUp($('#integNum'),pct,1600);
  }
  const row=(ok,a,b)=>`<div><i style="${ok?'':`border-color:rgba(${PAL.amr},.6);color:var(--amber)`}">${ok?'✓':'!'}</i>${a}<b>${b}</b></div>`;
  const cx=ST.codex&&!ST.codex.error?ST.codex:null,cb=cx&&cx.backup,L=WE.list||[];
  $('#integChk').innerHTML=row(n>0,'Claude 会话',`${n} 条`)+row(s.withTranscript===n&&n>0,'Claude 正文',`${s.withTranscript} / ${n} · ${bytes(v.transcriptBytes).s}`)
    +row(true,'项目记忆',`${v.memoryFiles} 个`)+row(v.claudeMd,'全局规则',v.claudeMd?'CLAUDE.md':'未发现')
    +row(!!cb||!(cx&&cx.live.exists),'Codex 会话',cb?`${cb.visible} 条`:cx&&cx.live.exists?'还没备份':'这台没有')
    +row(true,'网页导出',`${L.length} 条`);
}
/** 上面四张卡片：Claude、Codex、网页导出、备份库。点前三张进对应的页面。 */
function ovStats(){
  const s=ST.status,c=ST.codex&&!ST.codex.error?ST.codex:null,cb=c&&c.backup,y=c&&c.sync||{toHere:0,toVault:0};
  countUp($('#stCl'),s.sessions.length,1500);
  const syncTxt=!CURACC?'这台没登录 Claude':!ST.sync?'':SYNCED?'<em>已同步</em>':`<em class="am">可同步 +${ST.sync.newRecords+ST.sync.updatedRecords}</em>`;
  $('#stClD').innerHTML=`${ACC.length} 个账号${CURACC?` · 当前 ${esc(CURACC.name)}`:''}${syncTxt?' · '+syncTxt:''}`;
  countUp($('#stCx'),cb?cb.visible:0,1500);
  const nm=(y.machines||[]).length;
  $('#stCxD').innerHTML=!c?(ST.codex?'读取出错':'读取中…'):!cb?(c.live.exists?`这台 ${c.live.visible} 条 · <em class="am">还没备份</em>`:'这台没有 Codex'):`${nm||1} 台电脑 · ${cb.incomplete?'<em class="am">上次备份没做完</em>':y.vanished?`<em class="am">${y.vanished} 条等你确认</em>`:y.toHere?`<em class="am">可同步 +${y.toHere}</em>`:y.toVault?`<em class="am">${y.toVault} 条待备份</em>`:'<em>已同步</em>'}`;
  ovWebStat(true);
  const sz=bytes(vaultBytes());countUp($('#stVa'),sz.v,1500,sz.dec);$('#stVaU').textContent=sz.u;
  const lb=allHistory().find(e=>e.kind==='backup');
  $('#stVaD').innerHTML=`最近备份 ${lb?ago(Date.now()-parseTime(lb.time)):'<em class="am">还没有</em>'} · 只增不减`;
  // 迷你折线：最近的备份里会话数、大小的变化
  const bk=s.history.filter(e=>e.kind==='backup').slice(0,18).reverse();
  const cxh=(c&&c.history||[]).filter(e=>e.kind==='backup').slice(0,18).reverse();
  spark($('[data-spark="1"]'),bk.map(e=>e.sessions),11);
  spark($('[data-spark="2"]'),cxh.map(e=>e.sessions),22);
  spark($('[data-spark="4"]'),bk.map(e=>parseSize(e.size)),44);
}
function ovWebStat(anim=false){
  const L=WE.list||[],gpt=L.filter(r=>r.site==='chatgpt').length,last=L.reduce((m,r)=>Math.max(m,r.exportedAt||0),0);
  if(anim)countUp($('#stWe'),L.length,1500);else $('#stWe').textContent=L.length;
  $('#stWeD').innerHTML=L.length?`ChatGPT ${gpt} · Claude ${L.length-gpt} · 最近 ${ago(Date.now()-last)}`:'还没导出过 · 只存档，不能还原';
  const ts=L.map(r=>r.exportedAt||0).filter(Boolean).sort((a,b)=>a-b);
  spark($('[data-spark="3"]'),ts.length>=2?ts.slice(-18).map((_,i,arr)=>ts.length-arr.length+i+1):null,33);
}
VIEWS.overview={enter(){
  if(!ST)return;
  ovStats();setIntegrity();renderRecent();
  // 网页导出的清单不在 state 里：进来时读一次（5 秒内不重复读）
  if(Date.now()-OV.webAt>5000){OV.webAt=Date.now();
    call('webExports').then(r=>{WE.list=r.list;WE.dir=r.dir;if(CUR==='overview'){ovWebStat();setIntegrity(false);renderRecent();}}).catch(()=>{});}
},frame:drawMap};

/** 全部备份：这台的 Claude、Codex 都存进备份库（App 开着也可以，只写备份库）。返回每家的结果，没做的是 null。 */
async function backupAll(say){
  const out={claude:null,codex:null,errors:[]};
  let n=0;const off=ARK?ARK.onProgress(p=>{if(p.op==='backup'&&p.phase==='copy'){n++;say(`备份 Claude · ${n} 个文件`);}}):()=>{};
  try{
    say('备份 Claude…');
    try{out.claude=await call('backup');}catch(e){out.errors.push(['Claude',e]);}
    if(cxOk()&&ST.codex.live.exists){
      say('备份 Codex…');
      try{out.codex=await call('codexBackup');}catch(e){if(e.code!=='NO_CODEX')out.errors.push(['Codex',e]);}
    }
  }finally{off();}
  await refresh().catch(()=>{});
  return out;
}
/** 刚才那次备份做了什么（一句话）。 */
function backupLine(r){
  const p=[];
  if(r.claude)p.push(r.claude.files?`Claude 新增/更新 ${r.claude.files} 个文件`:'Claude 没有新内容');
  if(r.codex)p.push(r.codex.added||r.codex.updated?`Codex 新加 ${r.codex.added||0} 条、更新 ${r.codex.updated||0} 条`:'Codex 没有新内容');
  return p.join('，')||'没有要备份的';
}
/** 备份时发现备份库里有比这台还新的版本（来自别的电脑）：说清楚新的留着、没被盖掉；当前账号真有东西可同步时才叫用户去同步。 */
function aheadToast(n,where){
  if(!n)return;
  const can=!!(ST&&ST.sync&&!SYNCED);
  toast('新的版本留着了',`有 ${n} 个 Claude 文件，备份库里的比这台的还新（来自别的电脑），这次备份没有拿这台的旧版本去盖。${can?`要在这台用上，点${where}。`:'同步时用的就是新的，不用另外处理。'}`,can?'warn':'info',8000);
}
function ovLock(on){OV.busy=on;$('#btnBackup').disabled=on;$('#btnSyncAll').disabled=on;}
$('#btnBackup').onclick=async()=>{
  if(OV.busy)return;ovLock(true);SFX.engage();
  const lb=$('#btnBackup span'),say=t=>{lb.textContent=t;};
  try{
    const r=await backupAll(say);
    const parts=[];
    if(r.claude)parts.push(`Claude：新增/更新 ${r.claude.files} 个文件，备份里共 ${r.claude.sessions} 条会话`);
    if(r.codex)parts.push(`Codex：备份里共 ${r.codex.visible} 条会话${r.codex.added?`，新加 ${r.codex.added} 条`:''}${r.codex.updated?`，更新 ${r.codex.updated} 条`:''}`);
    if(parts.length)toast(r.errors.length?'只备份了一部分':'全部备份完成',parts.join('；'),r.errors.length?'warn':'ok',7000);
    for(const [app,e] of r.errors)toast(`${app} 没有备份`,e.message,'warn',8000);
    if(r.claude)aheadToast(r.claude.ahead,'「全部同步到这台」');
    if(r.codex&&r.codex.vanishedNew)await cxVanishAsk(r.codex.vanished,r.codex.vanishedAt,r.codex.vanishedUpTo);
  }finally{ovLock(false);say('⤓ 全部备份');}
};
{const f=$('#btnBackup').onclick;$('#btnBackup').onclick=()=>op('全部备份',f);}
/** 全部同步到这台：先备份，再把备份库里比这台新的合进这台的 Claude（当前登录的账号）和 Codex。没有更新的就什么都不写。 */
$('#btnSyncAll').onclick=async()=>{
  if(OV.busy)return;ovLock(true);SFX.engage();
  const lb=$('#btnSyncAll span'),say=t=>{lb.textContent=t;};
  try{
    const bk=await backupAll(say);
    for(const [app,e] of bk.errors)toast(`${app} 没有备份`,e.message,'warn',8000);
    // 备份没成功的那家这次不同步：同步前一定先备份好，这台还没备份的新内容才不会被盖掉
    const bad=new Set(bk.errors.map(([app])=>app));
    say('比对中…');
    // skip：只是说明（没登录 Claude、哪儿都没有 Codex）；block：本该比对、这次没比成或者先留着没加的（有这些就不说「已经是最新的」）
    let cl=null,cx=null;const skip=[],block=[];
    if(bad.has('Claude'))block.push('Claude：备份没成功（看刚才的提示），这次不同步，这台的 Claude 没动');
    else if(!CURACC)skip.push('Claude：这台还没登录 Claude（或者还没在「Code」栏开过会话），这次跳过');
    else{try{cl=await call('syncModel');}catch(e){block.push('Claude：'+e.message);}}
    if(bad.has('Codex'))block.push('Codex：备份没成功（看刚才的提示），这次不同步，这台的 Codex 没动');
    else if(cxOk()&&ST.codex.backup){try{cx=await call('codexPlan');}catch(e){block.push('Codex：'+e.message);}}
    else if(cxOk())skip.push('Codex：这台和备份库里都还没有 Codex 的会话');
    else block.push(ST&&ST.codex?'Codex：读取 Codex 的情况出错，这次跳过':'Codex：还没读到 Codex 的情况，这次跳过');
    // 这台 Codex 一下少了很多条、还没确认：先问（数据没了就加回来）
    if(cx&&(cx.vanished||[]).length&&(await cxVanishAsk(cx.vanished,cx.vanishedAt,cx.vanishedUpTo))){
      try{cx=await call('codexPlan');}catch(e){cx=null;block.push('Codex：'+e.message);}
    }
    if(cx&&(cx.vanished||[]).length)block.push(`Codex：这台一下少了的 ${cx.vanished.length} 条还在等你确认，这次先不加回来（备份库里都在，下次同步再问）`);
    const cs=cl&&!cl.summary.nothingToDo?cl.summary:null;
    const xa=cx?(cx.toAdd||[]).length:0,xu=cx?(cx.toUpdate||[]).length:0,xh=cx?cx.archivedAdd||0:0,xs=cx&&(xa||xu||xh)?cx:null;
    const notes=a=>a.length?`<div class="note">${a.map(esc).join('<br>')}</div>`:'';
    const skipHtml=notes(block)+notes(skip);
    if(!cs&&!xs){
      await modal(block.length?'这次没有同步':'已经是最新的',block.length?'NOTHING WRITTEN':'UP TO DATE',
        `<p>${block.length?'这次<b>什么都没写</b>：这台的 Claude、Codex 一点没改。原因：':'备份库里<b>没有比这台更新的会话</b>，所以这次什么都没写：这台的 Claude、Codex 一点没改。'}</p>${notes(block)}
         <ul>${cl?`<li>Claude · ${esc(CURACC.label)}：已经是最新的</li>`:''}${cx?`<li>Codex：${(cx.vanished||[]).length?'除了等你确认的那些，':''}已经是最新的，这台共 ${cx.mineCount} 条会话</li>`:''}</ul>
         <div class="note">刚才先做了一次备份：${esc(backupLine(bk))}。这台上比备份库还新的内容（比如这几天在这台聊过、还没备份的），这样就存进备份库了，不会被旧的盖掉。</div>${notes(skip)}`,
        [{label:'好',primary:true,value:'ok'}]);
      return;
    }
    const apps=[cs&&'Claude App',xs&&'ChatGPT App'].filter(Boolean).join(' 和 ');
    const v=await modal('全部同步到这台','SYNC ALL',
      `<p>已经先备份好了（${esc(backupLine(bk))}）。下面这些会从备份库合进这台：<b>这台原有的会话都留着</b>，同一条取较新的；被换掉的文件先存档，可以在「安全中心」撤销。</p>
       <div class="big four"><div><b style="color:var(--cyan)">${cs?cs.newRecords:0}</b>Claude 新建</div><div><b style="color:var(--cyan)">${cs?cs.updatedRecords:0}</b>Claude 更新</div><div><b style="color:var(--violet)">${xa}</b>Codex 新加</div><div><b style="color:var(--violet)">${xu}</b>Codex 更新</div></div>
       <ul>
         <li><b>Claude</b>：${cs?`写进当前登录的「${esc(CURACC.name)}」${cs.skippedDeleted?`（你删过、之后没再聊过的 ${cs.skippedDeleted} 条不恢复，备份里还在）`:''}`:cl?'已经是最新的，不用写':'这次跳过'}</li>
         <li><b>Codex</b>：${xs?`合进这台的 Codex，同步后共 ${cx.afterCount} 条${xh?`；另有 ${xh} 条归档了的会话这台没有，也一起放回来（在 Codex 的「已归档」里）`:''}`:cx?'已经是最新的，不用写':'这次跳过'}</li>
       </ul>${skipHtml}${xs?cxOlderNote(cx):''}
       <p class="tip">写入时 ${apps} 要是关着的。还开着的话，点「开始同步」后会请你先把它关掉（只是关掉程序，不是退出登录）。</p>`,
      [{label:'取消',value:'no'},{label:'开始同步',primary:true,value:'yes'}]);
    if(v!=='yes')return;
    let clR=null,xR=null;
    if(cs){
      if(!(await waitClaudeQuit('写入'))){toast('已取消','没有写入任何文件','info',5000);return;}
      say('写入 Claude…');clR=await call('restore');
    }
    if(xs){
      if(!(await waitCodexQuit('同步'))){
        await refresh().catch(()=>{});
        toast(clR?'Codex 没有同步':'已取消',clR?'Claude 已经同步好了；Codex 这部分取消了，什么都没改':'没有写入任何文件','info',7000);return;
      }
      say('写入 Codex…');xR=await call('codexRestore');
    }
    await refresh().catch(()=>{});
    await modal('同步完成','DONE',
      `<p>备份库里比这台新的会话已经合进来了：</p>
       <ul>${clR?`<li><b>Claude</b> · ${esc(CURACC?CURACC.label:'当前登录的账号')}：新建 ${cs.newRecords} 条、更新 ${cs.updatedRecords} 条会话（写入 ${clR.added} 个新文件、替换 ${clR.replaced} 个）。打开 Claude，在左侧列表里能看到。</li>`:''}
         ${xR?`<li><b>Codex</b>：新加 ${xR.shownAdded??xR.added} 条、更新 ${xR.shownUpdated??xR.updated} 条，现在共 ${xR.afterCount??cx.afterCount} 条${xR.archivedAdded?`；另有 ${xR.archivedAdded} 条归档了的会话放回了「已归档」里`:''}。打开 ChatGPT 的 Codex 能看到（第一次打开可能要重新登录）。</li>`:''}</ul>
       <p>原来的会话都还在。被换掉的文件存了档，要撤销到「安全中心」。</p>`,
      [{label:'好',primary:true,value:'ok'}]);
  }catch(e){
    await refresh().catch(()=>{});
    toast('同步没有完成',e.message,'warn',9000);
  }finally{ovLock(false);say('⟲ 全部同步到这台');}
};
{const f=$('#btnSyncAll').onclick;$('#btnSyncAll').onclick=()=>op('全部同步到这台',f);}

/* ============================================================
   02 Claude：备份、同步到当前登录的账号（会话合并引擎）
   时间线（秒）：0 扫描 · 2.3 比对去重 · 5.2 安全存档（在这里等用户确认、等 Claude 退出、真正写入）· 6.4 写入 · 9.6 完成
   ============================================================ */
const SY={cv:$('#cv-sync'),ctx:$('#cv-sync').getContext('2d'),parts:[],run:false,done:false,prep:false,hold:false,
  t0:0,T:0,logI:0,stepI:-1,clock0:0,log:[],model:null,res:null,C:[],srcs:[]};
const SY_END=9.6, SY_HOLD=5.2;
const SY_STEPS=[0,2.3,5.2,6.4,SY_END];
const MAXP=240;
function phyllo(i,n,R){const r=R*Math.sqrt((i+.5)/Math.max(1,n)),a=i*2.39996;return [Math.cos(a)*r,Math.sin(a)*r];}
function buildSync(model){
  // 来源账号（最多 4 个圈，多的并进最后一个）
  let srcs=model.sources.map(s=>({...s,acc:accOf(s.app+'/'+s.scope)}));
  if(srcs.length>4){const rest=srcs.slice(3);srcs=srcs.slice(0,3);srcs.push({names:[...new Set(rest.flatMap(s=>s.names))],acc:null,rest:rest.length});}
  srcs.forEach((s,i)=>{s.k=s.acc?s.acc.k:'+';s.tag=s.acc?s.acc.tag:'OTHERS';s.color=s.acc?s.acc.color:PAL.ix;s.name=s.acc?s.acc.name:`其他 ${s.rest} 个账号`;s.spr=sprite(s.color);});
  const surv=new Set([...model.newNames,...model.updatedNames]);
  const total=srcs.reduce((n,s)=>n+s.names.length,0);
  const f=total>MAXP?MAXP/total:1;
  const r=mulberry32(42),P=[],chosen=new Map();
  srcs.forEach((s,si)=>{const step=1/f;let acc=0;s.vis=[];
    s.names.forEach((nm,ni)=>{acc+=1;if(acc<step&&ni)return;acc-=step;
      const own=surv.has(nm)&&!chosen.has(nm);if(own)chosen.set(nm,true);
      const p={acc:si,i:s.vis.length,nm,surv:own,r1:r(),r2:r(),r3:r()};s.vis.push(p);P.push(p);});});
  const survivors=P.filter(p=>p.surv);
  survivors.forEach((p,m)=>p.m=m);
  // 重复的跟在同一会话的幸存者后面进核心，并在那里消失
  const sIdx=new Map(survivors.map(p=>[p.nm,p]));
  let dm=survivors.length;
  for(const p of P){p.u1=1+p.r2*.45;
    if(p.surv)p.d1=2.35+p.r1*1.5;
    else{const tw=sIdx.get(p.nm);p.m=tw?tw.m:dm++;p.d1=tw?Math.max(2.35,tw.d1+tw.u1+.2+p.r1*.25-p.u1):2.35+p.r1*1.5;}
    p.arr=p.d1+p.u1;}
  const coreN=Math.max(1,dm);
  for(const p of P){p.d2=6.45+(p.m/coreN)*2.0+p.r3*.12;p.u2=.85;}
  // 目标账号原有的会话
  const gN=Math.min(model.target.names.length,Math.round(MAXP*.5));
  for(let i=0;i<gN;i++)P.push({acc:-1,i,m:-1,surv:true,gamma0:true,d1:1e9,arr:1e9,d2:1e9,u2:1,r1:.5,r2:.5,r3:.5,gi:i});
  SY.parts=P;SY.srcs=srcs;SY.coreN=coreN;SY.gN=gN;SY.survN=survivors.length;
  SY.copies=total;SY.dups=Math.max(0,total-surv.size);
  SY.layout&&SY.w&&SY.layout();
}
SY.layout=function(){const w=SY.w,h=SY.h,m=Math.min(w,h),n=SY.srcs.length||1;
  const mx=Math.max(1,...SY.srcs.map(s=>s.names.length));
  SY.C=SY.srcs.map((s,i)=>({x:w*.13,y:n===1?h*.5:h*(.2+.6*i/(n-1)),R:m*(n>2?.055:.07)+m*(n>2?.04:.05)*Math.sqrt(s.names.length/mx)}));
  SY.core={x:w*.5,y:h*.5,R:m*.2};SY.G={x:w*.86,y:h*.5,R:m*.12};
  const gTot=SY.gN+SY.survN;
  for(const p of SY.parts){
    if(p.acc>=0)p.ho=phyllo(p.i,SY.srcs[p.acc].vis.length,SY.C[p.acc].R);
    p.co=p.m>=0?phyllo(p.m,SY.coreN,SY.core.R*.82):[0,0];
    p.go=phyllo(p.gamma0?p.gi:SY.gN+(p.m||0),Math.max(1,gTot),SY.G.R);
  }};
const rot=([x,y],a)=>[x*Math.cos(a)-y*Math.sin(a),x*Math.sin(a)+y*Math.cos(a)];
function bez(a,b,c,k){const u=1-k;return [u*u*a[0]+2*u*k*b[0]+k*k*c[0],u*u*a[1]+2*u*k*b[1]+k*k*c[1]];}
function ctrlPt(a,b,r){const mx=(a[0]+b[0])/2,my=(a[1]+b[1])/2,dx=b[0]-a[0],dy=b[1]-a[1];const off=(r-.5)*.9;return [mx-dy*off,my+dx*off];}
function syPos(p,T,t){
  if(p.gamma0){const g=rot(p.go,t*.1);return {x:SY.G.x+g[0],y:SY.G.y+g[1],a:1};}
  const C=SY.C[p.acc],ho=rot(p.ho,t*.12*(p.acc%2?1:-1)),H=[C.x+ho[0],C.y+ho[1]];
  if(T<p.d1)return {x:H[0],y:H[1],a:1,home:true};
  const co=rot(p.co,T*.35),CT=[SY.core.x+co[0],SY.core.y+co[1]];
  if(T<p.arr){const k=ease((T-p.d1)/p.u1),q=bez(H,ctrlPt(H,CT,p.r2),CT,k);return {x:q[0],y:q[1],a:1,mv:true};}
  if(!p.surv||SY.noWrite){return {x:CT[0],y:CT[1],a:p.surv?clamp(1-(T-6.4)/.6):clamp(1-(T-p.arr)/.35),flash:p.surv?undefined:T-p.arr};}
  const go=rot(p.go,t*.1),GT=[SY.G.x+go[0],SY.G.y+go[1]];
  if(T<p.d2)return {x:CT[0],y:CT[1],a:1};
  if(T<p.d2+p.u2){const k=ease((T-p.d2)/p.u2),q=bez(CT,ctrlPt(CT,GT,p.r3*.6+.2),GT,k);return {x:q[0],y:q[1],a:1,mv:true};}
  return {x:GT[0],y:GT[1],a:1,inG:true};
}
function ring(c,x,y,r,col,lw=1.2,dash){c.strokeStyle=col;c.lineWidth=lw;if(dash)c.setLineDash(dash);c.beginPath();c.arc(x,y,r,0,7);c.stroke();c.setLineDash([]);}
function syElapsed(){return (performance.now()-SY.clock0)/1000;}
function drawSync(t){
  if(!fitCanvas(SY))return;const c=SY.ctx,w=SY.w,h=SY.h;c.clearRect(0,0,w,h);
  if(SY.run&&!SY.prep&&!SY.hold){SY.T=(performance.now()-SY.t0)/1000;}
  const T=SY.prep?0:SY.done?99:SY.run?SY.T:0;
  if(SY.run){const e=syElapsed();$('#syClock').textContent=`${pad(Math.floor(e/60))}:${pad(Math.floor(e%60))}.${Math.floor(e*10)%10}`;}
  if(SY.run&&!SY.prep){
    while(SY.logI<SY.log.length&&T>=SY.log[SY.logI][0]){syLog(SY.log[SY.logI][1],SY.log[SY.logI][2]);SY.logI++;}
    let si=0;for(let i=0;i<SY_STEPS.length;i++)if(T>=SY_STEPS[i])si=i;if(si!==SY.stepI){SY.stepI=si;syStep(si);}
    if(!SY.hold&&!SY.passed&&T>=SY_HOLD){SY.hold=true;SY.holdAt=performance.now();syGate();}
    if(T>=SY_END){SY.run=false;SY.done=true;syFinish();}
  }
  c.strokeStyle=`rgba(${PAL.lnr},.05)`;c.lineWidth=1;for(let x=0;x<w;x+=40){c.beginPath();c.moveTo(x,0);c.lineTo(x,h);c.stroke();}for(let y=0;y<h;y+=40){c.beginPath();c.moveTo(0,y);c.lineTo(w,y);c.stroke();}
  // 准备阶段（备份进行中）：来回扫描
  if(SY.prep){const k=(t*.6)%1,sx=w*k;const sg=c.createLinearGradient(sx-140,0,sx,0);sg.addColorStop(0,`rgba(${PAL.cyr},0)`);sg.addColorStop(1,`rgba(${PAL.cyr},.25)`);c.fillStyle=sg;c.fillRect(sx-140,0,140,h);
    c.strokeStyle=`rgba(${PAL.cyr},.9)`;c.lineWidth=1.5;c.beginPath();c.moveTo(sx,0);c.lineTo(sx,h);c.stroke();
    c.textAlign='center';c.fillStyle=PAL.cy;c.font='600 12px '+MONO;c.fillText('BACKING UP · 正在备份本机所有账号',w/2,h/2-8);
    c.fillStyle=PAL.dim;c.font='12px '+FONT;c.fillText(SY.prepText||'',w/2,h/2+14);return;}
  if(!SY.model){ // 还没开始：只画核心和当前账号
    const K={x:w*.5,y:h*.5,R:Math.min(w,h)*.2};c.save();c.translate(K.x,K.y);c.rotate(t*.4);ring(c,0,0,K.R+18,`rgba(${PAL.cyr},.35)`,1.2,[3,7]);c.rotate(-t*.9);ring(c,0,0,K.R+28,`rgba(${PAL.vir},.3)`,1.6,[50,26,6,26]);c.restore();
    return;}
  const font=FONT;
  let inG=0,dedup=0;
  for(const p of SY.parts){if(p.gamma0)continue;if(!p.surv&&T>p.arr)dedup++;if(p.surv&&!SY.noWrite&&T>=p.d2+p.u2)inG++;}
  SY.C.forEach((C,i)=>{const s=SY.srcs[i],col=s.color;ring(c,C.x,C.y,C.R+14,hexA(col,.5),1.2);ring(c,C.x,C.y,C.R+22,hexA(col,.25),1,[2,6]);
    c.fillStyle=col;c.font='600 13px '+MONO;c.textAlign='left';c.fillText(s.tag+(s.acc&&s.acc.mode?' · '+s.acc.mode:''),C.x+C.R+30,C.y-6);
    c.fillStyle=PAL.txt;c.font='600 13px '+font;c.fillText(s.name+' · '+s.names.length+' 条',C.x+C.R+30,C.y+12);
    c.fillStyle=PAL.dim;c.font='10.5px '+font;c.fillText(T>5.2?'原数据 · 只读未改动':'来源账号',C.x+C.R+30,C.y+28);});
  if(!SY.srcs.length){c.fillStyle=PAL.dim;c.font='12px '+font;c.textAlign='left';c.fillText('备份里没有其他账号的会话',w*.05,h*.5);}
  const G=SY.G,gcol=PAL.gr,tgt=CURACC;
  const realNew=SY.model.summary.newRecords,prog=SY.survN?inG/SY.survN:0;
  const gn=SY.model.target.names.length+Math.round((SY.done&&!SY.noWrite?1:prog)*realNew);
  const gp=SY.done?1+Math.sin(t*3)*.03:1;
  ring(c,G.x,G.y,(G.R+16)*gp,hexA(gcol,.6),1.5);ring(c,G.x,G.y,G.R+26,hexA(gcol,.25),1,[3,7]);
  c.textAlign='center';c.fillStyle=gcol;c.font='600 13px '+MONO;c.fillText((tgt?tgt.name:'TARGET')+' · 当前登录',G.x,G.y-G.R-38);
  c.fillStyle=PAL.txt;c.font='500 30px '+MONO;c.fillText(gn,G.x,G.y+G.R+62);
  c.fillStyle=PAL.dim;c.font='11px '+font;c.fillText('条会话',G.x,G.y+G.R+80);
  const K=SY.core;c.save();c.translate(K.x,K.y);
  const kg=c.createRadialGradient(0,0,0,0,0,K.R+40);kg.addColorStop(0,`rgba(${PAL.cyr},${T>2.3&&T<9?.22:.1})`);kg.addColorStop(1,`rgba(${PAL.cyr},0)`);c.fillStyle=kg;c.beginPath();c.arc(0,0,K.R+40,0,7);c.fill();
  c.rotate(t*.4);ring(c,0,0,K.R+18,`rgba(${PAL.cyr},.55)`,1.2,[3,7]);c.rotate(-t*.9);ring(c,0,0,K.R+28,`rgba(${PAL.vir},.5)`,1.6,[50,26,6,26]);c.restore();
  c.textAlign='center';c.fillStyle=PAL.cy;c.font='600 11px '+MONO;c.fillText('MERGE CORE',K.x,K.y-K.R-40);
  if(T>2.3){const shown=Math.round(SY.dups*clamp(dedup/Math.max(1,SY.parts.filter(p=>!p.surv&&!p.gamma0).length)));c.fillStyle=PAL.vi;c.font='500 12px '+MONO;c.fillText('去重 '+(T>5?SY.dups:shown)+' / '+SY.dups,K.x,K.y+K.R+48);}
  if(SY.run&&T<2.3){const sx=w*(T/2.2);const sg=c.createLinearGradient(sx-120,0,sx,0);sg.addColorStop(0,`rgba(${PAL.cyr},0)`);sg.addColorStop(1,`rgba(${PAL.cyr},.28)`);c.fillStyle=sg;c.fillRect(sx-120,0,120,h);
    c.strokeStyle=`rgba(${PAL.cyr},.9)`;c.lineWidth=1.5;c.beginPath();c.moveTo(sx,0);c.lineTo(sx,h);c.stroke();}
  if(T>2.2&&T<6){const al=clamp((T-2.2)/.4)*clamp((6-T)/.5);SY.C.forEach((C,i)=>{c.strokeStyle=hexA(SY.srcs[i].color,.35*al);c.lineWidth=1;c.setLineDash([4,6]);c.lineDashOffset=-t*30;c.beginPath();c.moveTo(C.x,C.y);c.quadraticCurveTo((C.x+K.x)/2,C.y,K.x,K.y);c.stroke();c.setLineDash([]);});}
  if(T>6.2&&!SY.noWrite){const al=SY.done?.35:clamp((T-6.2)/.4);const lg=c.createLinearGradient(K.x,0,G.x,0);lg.addColorStop(0,hexA(PAL.cy,.6*al));lg.addColorStop(1,hexA(PAL.gr,.6*al));
    c.strokeStyle=lg;c.lineWidth=2;c.beginPath();c.moveTo(K.x,K.y);c.lineTo(G.x,G.y);c.stroke();}
  c.globalCompositeOperation=PAL.add;
  if(T>2.3)for(const p of SY.parts){if(p.acc<0)continue;const C=SY.C[p.acc],ho=rot(p.ho,t*.12*(p.acc%2?1:-1));c.globalAlpha=.22;c.drawImage(SY.srcs[p.acc].spr,C.x+ho[0]-4,C.y+ho[1]-4,8,8);}
  c.globalAlpha=1;
  for(const p of SY.parts){
    const q=syPos(p,T,t);if(q.a<=0&&!(q.flash<.5))continue;
    let spr=p.acc>=0?SY.srcs[p.acc].spr:SPR.g;if(q.inG||(T>p.d2&&p.surv&&!p.gamma0&&!SY.noWrite))spr=SPR.g;
    let s=8;if(SY.run&&T<2.3&&q.home){const sx=w*(T/2.2);if(q.x<sx){s=11;spr=SPR.w;}}
    if(q.mv){for(let k=1;k<=3;k++){const qq=syPos(p,T-k*.035,t-k*.035);c.globalAlpha=.35/k;c.drawImage(spr,qq.x-s/2,qq.y-s/2,s,s);}c.globalAlpha=1;s=11;}
    if(q.a>0){c.globalAlpha=q.a;c.drawImage(spr,q.x-s/2,q.y-s/2,s,s);c.globalAlpha=1;}
    if(q.flash!==undefined&&q.flash<.45){const k=q.flash/.45;c.globalAlpha=1-k;c.strokeStyle=LIGHT?PAL.cy:'#ffffff';c.lineWidth=1.5;c.beginPath();c.arc(q.x,q.y,3+k*14,0,7);c.stroke();c.drawImage(SPR.w,q.x-10,q.y-10,20,20);c.globalAlpha=1;}
  }
  c.globalCompositeOperation='source-over';
  if(T>5.15&&(T<6.8||SY.hold)){const k=SY.hold?.5+Math.sin(t*3)*.08:clamp((T-5.15)/1.4);c.globalAlpha=SY.hold?.9:Math.sin(k*Math.PI);c.strokeStyle=PAL.am;c.lineWidth=2;
    c.beginPath();for(let i=0;i<=6;i++){const a=i/6*Math.PI*2+Math.PI/6,r=K.R+30+k*30;i?c.lineTo(K.x+Math.cos(a)*r,K.y+Math.sin(a)*r):c.moveTo(K.x+Math.cos(a)*r,K.y+Math.sin(a)*r);}c.stroke();
    c.fillStyle=PAL.am;c.font='600 12px '+MONO;c.textAlign='center';c.fillText(SY.hold?'SAFE · 等待确认':'SAFE · 原文件已存档',K.x,K.y-K.R-62);c.globalAlpha=1;}
  if(SY.done){for(let i=0;i<3;i++){const k=((t*.6+i/3)%1);c.globalAlpha=(1-k)*.6;ring(c,G.x,G.y,G.R+16+k*60,gcol,1.5);}c.globalAlpha=1;}
}
function syLog(tag,msg){
  const box=$('#syLog');if($('.idle',box))box.innerHTML='';
  const e=syElapsed();
  const ln=document.createElement('div');ln.className='ln';
  ln.innerHTML=`<span class="ts">${pad(Math.floor(e/60))+':'+pad(Math.floor(e%60))+'.'+Math.floor(e*10)%10}</span><span class="tg ${tag}">${tag}</span><span class="msg"></span>`;
  box.appendChild(ln);while(box.children.length>16)box.firstChild.remove();box.scrollTop=box.scrollHeight;
  const m=$('.msg',ln);let i=0;const iv=setInterval(()=>{m.textContent=msg.slice(0,++i);if(i%2===0)SFX.data();if(i>=msg.length)clearInterval(iv);},14);
}
function syStep(si){$$('#syStep .step').forEach((s,i)=>{s.classList.toggle('ok',i<si||(si===4&&i===4));s.classList.toggle('on',i===si&&si<4);s.querySelector('i').textContent=(i<si||(si===4))?'✓':i+1;});}
function syScript(model){
  const sm=model.summary,L=[],t=CURACC;
  L.push([0,'INIT',`载入备份库 · ${SY.srcs.length+1} 个账号`]);
  SY.srcs.slice(0,3).forEach((s,i)=>L.push([.45+i*.45,'SCAN',`${s.name} · ${s.names.length} 条会话`]));
  L.push([1.6,'SCAN',`当前登录的${t?t.name:'账号'} · ${model.target.names.length} 条会话`]);
  L.push([1.95,'SCAN',`正文关联 ${ST.status.withTranscript}/${ST.status.sessions.length} ✓`]);
  L.push([2.4,'DIFF',`比对 ${SY.copies+model.target.names.length} 条记录`]);
  L.push([3.7,'DIFF',SY.dups?`${SY.dups} 条重复 → 留最新版`:'没有重复的会话']);
  L.push([4.75,'DIFF',`新建 ${sm.newRecords} · 更新 ${sm.updatedRecords} · 已是最新 ${sm.upToDate}`]);
  if(sm.skippedDeleted)L.push([4.95,'SKIP',`${sm.skippedDeleted} 条你删过、之后没再聊过 → 不恢复（备份里还在）`]);
  L.push([5.25,'SAFE','原账号只读 · 不写入']);
  return L;
}
async function syStart(){
  if(SY.run||!ST)return;
  if(!CURACC){toast('没有找到当前账号','请先打开 Claude 登录，并在「Code」栏开一个会话，再来同步。','warn',6000);return;}
  SFX.engage();
  Object.assign(SY,{run:true,prep:true,done:false,hold:false,passed:false,noWrite:false,model:null,res:null,parts:[],srcs:[],C:[],logI:0,stepI:-1,clock0:performance.now(),prepText:'准备中…'});
  $('#engage').classList.add('hide');$('#syRes').classList.add('hide');
  $('#syLog').innerHTML='';$('#rNew').textContent='0';$('#rDup').textContent='0';$('#rRep').textContent='0';$('#rLine').textContent='—';
  $('#syStage .live').textContent='RUNNING';syStep(0);
  syLog('BACKUP','先备份本机所有账号 …');
  const prog={n:0,b:0},off=ARK.onProgress(p=>{if(p.op==='backup'&&p.phase==='copy'){prog.n++;prog.b+=p.bytes;SY.prepText=`已复制 ${prog.n} 个文件 · ${bytes(prog.b).s}`;}});
  try{
    const b=await call('backup');off();SY.bk=b;
    syLog('BACKUP',`备份完成 · 新增/更新 ${b.files} 个文件（${bytes(b.bytes).s}）`);
    if(b.ahead)syLog('WAIT',`${b.ahead} 个文件备份里的更新（来自别的电脑），已保留`);
    await refresh();
    const model=await call('syncModel');
    SY.model=model;buildSync(model);SY.log=syScript(model);
    SY.noWrite=model.summary.nothingToDo;
    $('#syRoute').innerHTML=`来源 <b>${SY.srcs.map(s=>s.name).join('、')||'—'}</b> → 目标 <b>${CURACC.label}</b>`;
    SY.prep=false;SY.t0=performance.now();SY.T=0;
    setTimeout(()=>toast('开始同步',`正在比对 ${SY.srcs.length+1} 个账号的会话`,'info',3000),200);
  }catch(e){off();syFail(e);}
}
/** 走到「安全存档」时：确认 → 等 Claude 退出 → 真正写入 → 动画继续。 */
async function syGate(){
  const sm=SY.model.summary,resume=()=>{SY.t0+=performance.now()-SY.holdAt;SY.hold=false;SY.passed=true;};
  if(sm.nothingToDo){SY.noWrite=true;SY.log.push([5.85,'SAFE','无需写入任何文件'],[6.5,'DONE','当前账号已经是最新的']);resume();return;}
  let html=`<p>会话会写进<b>当前登录的${esc(CURACC.name)}</b>（${esc(CURACC.mode||'Claude')} · ID ${esc(CURACC.short)}）。别的账号只读，不会改动。</p>
    <div class="big"><div><b style="color:var(--cyan)">${sm.newRecords}</b><small>新建会话</small></div><div><b style="color:var(--violet)">${sm.updatedRecords}</b><small>更新会话</small></div><div><b>${sm.addFiles+sm.updateFiles}</b><small>聊天正文等文件</small></div></div>`;
  if(sm.updatedRecords||sm.updateFiles)html+=`<p>被更新的 ${sm.updatedRecords+sm.updateFiles} 个文件，原来的版本会先存进恢复记录，随时可以在「安全中心」撤销。</p>`;
  if(sm.noTranscript)html+=`<div class="note">${sm.noTranscript} 条会话没有聊天正文（备份之前就被 Claude 清理了），点开会是空的。</div>`;
  if(sm.lostCwd.length)html+=`<div class="note">这台电脑上没有下面这些项目文件夹，对应的会话可能打不开（换了电脑或用户名时常见，把项目拷过来就好）：<ul>${sm.lostCwd.slice(0,6).map(c=>`<li>${esc(c)}</li>`).join('')}${sm.lostCwd.length>6?`<li>…共 ${sm.lostCwd.length} 个</li>`:''}</ul></div>`;
  if(sm.split)html+=`<div class="note">${sm.split} 份聊天正文在这台电脑和备份里各有新内容（同一会话在两处分别聊过），保留这台电脑上的。</div>`;
  html+=`<p class="tip">写入时 Claude App 要是关着的。还开着的话，点「确认写入」后会请你先把它关掉（只是关掉程序，不是退出登录）。</p>`;
  syLog('WAIT','等待确认写入 …');
  const v=await modal('确认写入当前账号','CONFIRM',html,[{label:'取消',value:'no'},{label:'确认写入',primary:true,value:'yes'}]);
  if(v!=='yes'){syCancel('已取消，没有写入任何文件');return;}
  if(!(await waitClaudeQuit('写入'))){syCancel('已取消，没有写入任何文件');return;}
  syLog('SAFE',sm.updatedRecords||sm.updateFiles?'替换前原文件先存档':'只新建，不替换任何文件');
  try{
    const r=await call('restore');SY.res=r;
    SY.log.push([6.5,'WRITE',`写入${CURACC.label} …`],[8.45,'WRITE',`新建 ${r.added} 个文件 · 替换 ${r.replaced} 个`],[9.0,'VERIFY','写入清单已保存']);
    resume();
  }catch(e){syFail(e);}
}
function syCancel(msg){SY.run=false;SY.hold=false;syLog('SKIP',msg);$('#syStage .live').textContent='READY';$('#engage').classList.remove('hide');$$('#syStep .step').forEach((s,i)=>{s.className='step';s.querySelector('i').textContent=i+1;});}
function syFail(e){SY.run=false;SY.prep=false;SY.hold=false;syLog('ERROR',e.message);$('#syStage .live').textContent='ERROR';$('#engage').classList.remove('hide');
  toast(e.code==='EMPTY_ACCOUNT'?'新账号还没有会话':'同步没有完成',e.message,'warn',8000);}
async function syFinish(){
  $('#syStage .live').textContent='DONE';syStep(4);
  const sm=SY.model.summary,e=syElapsed();
  syLog('DONE',`同步完成 · 用时 ${e.toFixed(1)} s`);
  await refresh().catch(()=>{});
  const tot=CURACC?CURACC.n:0;
  $('#syRes').classList.remove('hide');countUp($('#rNew'),SY.noWrite?0:sm.newRecords,900);countUp($('#rDup'),SY.dups,900);$('#rRep').textContent=SY.noWrite?0:sm.updatedRecords;
  $('#rLine').innerHTML=`${CURACC?esc(CURACC.label):'当前账号'} 现有 <b>${tot}</b> 条会话`;
  if(SY.noWrite)toast('已经是最新的',`备份库里没有比${CURACC?CURACC.label:'当前账号'}更新的会话，什么都没写。${SY.bk&&SY.bk.files?`这台的新内容（${SY.bk.files} 个文件）刚才先存进了备份库，不会被旧的盖掉。`:'这台和备份库本来就一致。'}`,'ok',8000);
  else toast('同步完成',`当前账号新建 ${sm.newRecords} 条、更新 ${sm.updatedRecords} 条会话。请打开 Claude 查看左侧列表。`,'ok',7000);
}
const syGo=()=>op('Claude 同步到这台',syStart);
$('#engage').onclick=syGo;
$('#sySync').onclick=syGo;
/** 只备份：这台所有 Claude 账号的会话存进备份库（Claude 开着也可以，只写备份库）。 */
$('#syBackup').onclick=async()=>{
  const b=$('#syBackup'),lb=$('#syBackup span');if(b.disabled||SY.run)return;b.disabled=true;lb.textContent='备份中…';SFX.engage();
  let n=0;const off=ARK?ARK.onProgress(p=>{if(p.op==='backup'&&p.phase==='copy'){n++;lb.textContent=`备份中 · ${n} 个文件`;}}):()=>{};
  try{const r=await call('backup');await refresh();toast('Claude 已备份',`新增/更新 ${r.files} 个文件（${bytes(r.bytes).s}），备份里共 ${r.sessions} 条会话`,'ok',5200);
    aheadToast(r.ahead,'「同步到这台」');}
  catch(e){toast('备份没有完成',e.message,'warn',7000);}
  finally{off();b.disabled=false;lb.textContent='⤓ 只备份';}
};
{const f=$('#syBackup').onclick;$('#syBackup').onclick=()=>op('Claude 备份',f);}
function syReset(){if(SY.run)return;SY.done=false;SY.model=null;SY.parts=[];$('#engage').classList.remove('hide');
  $('#syLog').innerHTML='<div class="ln idle">等待指令 … 点「同步到这台」<span class="cur"></span></div>';$('#syClock').textContent='00:00.0';
  $$('#syStep .step').forEach((s,i)=>{s.className='step';s.querySelector('i').textContent=i+1;});$('#syStage .live').textContent='READY';
  $('#syRes').classList.add('hide');$('#rNew').textContent='0';$('#rDup').textContent='0';$('#rRep').textContent='0';$('#rLine').textContent='—';}
VIEWS.sync={frame:drawSync,primary:syGo,reset:syReset,enter(){
  if(!SY.run&&!SY.done&&ST){const others=ACC.filter(a=>!a.current&&a.backupN);$('#syRoute').innerHTML=`来源 <b>${others.map(a=>a.name).join('、')||'—'}</b> → 目标 <b>${CURACC?CURACC.label:'—'}</b>`;}
}};

/* ============================================================
   05 局域网同步：两台电脑互传备份。拿过来（左边另一台 → 右边这台），或者发过去（点中间的箭头换方向）
   ============================================================ */
const MG={state:'idle',dir:'pull',serving:null,flow:0,ph:0,lastT:0,pct:0,part:'',kinds:null,lens:[1,1,1],pk:[],prog:null,doneAt:0,sent:0,served:null};
/** 数据从右边（这台）流向左边：这台在被别的电脑拿，或者选了「发过去」。 */
const mgRev=()=>!!MG.serving||MG.dir==='push';
const PT={L:210,R:1090};
const CODES=[
  '{"cliSessionId":"…","title":"…","lastActivityAt":…,"cwd":"…"}  {"cliSessionId":"…',
  '0x7F3A 0x9C1E 0x4B2D 0xE8C7 0x04AB 0x5BE0 0x71D4 0x2C9F 0xA0E3 0x66B1 0x3D58 0xF20C 0x8E47 0x19AA',
  'local_*.json ▸ rollout-*.jsonl ▸ state.sqlite ▸ memory/ ▸ CLAUDE.md ▸ file-history/ ▸',
  '>> PACK  >> VERIFY  >> STREAM  >> MERGE ~/会话方舟备份  >> OK',
];
function screenRows(x,y0,step,seed){const r=mulberry32(seed);let s='';
  for(let i=0;i<8;i++)s+=`<g class="row" opacity="1"><rect class="sr-d" x="${x}" y="${(y0+i*step).toFixed(1)}" width="5" height="5" rx="1"/><rect class="sr-b" x="${x+10}" y="${(y0+1+i*step).toFixed(1)}" width="${(50+r()*80).toFixed(0)}" height="3.4" rx="1.7"/></g>`;
  return s;}
/** 一台电脑的图：笔记本或台式机，以 cx 为中心。 */
function devMarkup(cx,kind,seed){
  if(kind==='desktop')return `<g transform="translate(${cx} 386) scale(.82) translate(${-cx} -386)">
    <rect x="${cx-94}" y="214" width="188" height="118" rx="7" class="frame"/><rect x="${cx-86}" y="222" width="172" height="102" rx="2" fill="url(#gScreen)"/>
    <g class="rows">${screenRows(cx-78,230,10.8,seed)}</g>
    <path d="M${cx-12} 332 L${cx-18} 350 H${cx+18} L${cx+12} 332" class="frame"/><rect x="${cx-64}" y="356" width="128" height="30" rx="8" class="frame"/>
    <circle cx="${cx-48}" cy="371" r="2.2" class="led"/></g>`;
  return `<g transform="translate(${cx} 365) scale(.82) translate(${-cx} -365)">
    <rect x="${cx-92}" y="230" width="184" height="114" rx="7" class="frame"/><rect x="${cx-84}" y="238" width="168" height="98" rx="2" fill="url(#gScreen)"/>
    <g class="rows">${screenRows(cx-76,246,10.6,seed)}</g>
    <path d="M${cx-114} 344 H${cx+114} L${cx+134} 360 Q${cx+135} 365 ${cx+129} 365 H${cx-129} Q${cx-135} 365 ${cx-134} 360 Z" class="frame"/>
    <rect x="${cx-22}" y="345" width="44" height="3.5" rx="1.7" class="notch"/></g>`;
}
/** 小图标（左栏用）：笔记本或台式机。 */
function devIcon(kind){
  return kind==='desktop'?'<rect x="5" y="3" width="30" height="19" rx="2"/><path d="M17 22l-1.5 4h9L23 22M12 27h16"/>'
    :'<rect x="7" y="5" width="26" height="17" rx="2"/><path d="M3 24h34l-2 3H5z"/>';
}
const arcY=k=>k==='desktop'?239:248;
function arcD(c){const l=[PT.L,arcY(MG.kinds&&MG.kinds.L)],r=[PT.R,arcY(MG.kinds&&MG.kinds.R)],a=mgRev()?r:l,b=mgRev()?l:r;return `M${a[0]} ${a[1]} Q${c[0]} ${c[1]} ${b[0]} ${b[1]}`;}
function setArcs(){
  $('#arcA').setAttribute('d',arcD([650,-120]));$('#arcB').setAttribute('d',arcD([650,-190]));$('#arcC').setAttribute('d',arcD([650,-55]));
  MG.lens=['#arcA','#arcB','#arcC'].map(s=>{try{return $(s).getTotalLength()||1;}catch(e){return 1;}});
  const src=mgRev()?'R':'L',dst=mgRev()?'L':'R';
  $('#emit').setAttribute('cx',PT[src]);$('#emit').setAttribute('cy',arcY(MG.kinds&&MG.kinds[src]));
  $('#recv').setAttribute('cx',PT[dst]);$('#recv').setAttribute('cy',arcY(MG.kinds&&MG.kinds[dst]));
  $('#doneMark').setAttribute('transform',`translate(${PT[dst]} 150)`);
  mgProg(MG.pct);
}
(function buildMg(){
  let f='';for(let i=-14;i<=14;i++){const x=650+i*95;f+=`<line x1="${650+i*8}" y1="372" x2="${x}" y2="480"/>`;}
  for(const y of [380,392,408,428,452,480])f+=`<line x1="0" y1="${y}" x2="1300" y2="${y}"/>`;
  $('#floor').innerHTML=f;
  ['tpA','tpB','tpC','tpD'].forEach((id,i)=>$('#'+id).textContent=(CODES[i]+'   ').repeat(3));
  let p='';for(let i=0;i<18;i++)p+=`<g class="pkt" style="opacity:0"><rect class="pk-glow" x="-9" y="-6" width="18" height="12" rx="4" filter="url(#fPkt)"/><rect class="pk-core" x="-6" y="-3.5" width="12" height="7" rx="2"/></g>`;
  $('#pkts').innerHTML=p;MG.pk=$$('#pkts .pkt');
})();
/** 两边的电脑：左边是另一台，右边是这台。拿过来：左 → 右；发过去、或者别的电脑来拿这台的：右 → 左。 */
function mgRoles(){
  const st=LN.st,me=st?st.name:(ST?ST.device.name:'这台电脑'),peer=LN.sel&&lnPeer(LN.sel),srv=MG.serving,push=!srv&&MG.dir==='push',rev=!!srv||push;
  const other=srv?srv.name:(peer?peer.name:'另一台电脑');
  $('#nameL').textContent=other;$('#nameR').textContent=me;
  $('#roleL').textContent=srv?'TARGET · 来拿备份的电脑':push?'TARGET · 发给它':'SOURCE · 拿它的备份';$('#roleL').setAttribute('class','devrole '+(rev?'dst':'src'));
  $('#roleR').textContent=srv?'SOURCE · 这台在发送':push?'SOURCE · 这台':'TARGET · 这台';$('#roleR').setAttribute('class','devrole '+(rev?'src':'dst'));
  $('#selL').textContent=other;$('#selR').textContent=me;
  $('#selRoleL').textContent=srv?'来拿的电脑 · TO':push?'发到 · TO':'从 · FROM';$('#selRoleR').textContent=rev?'从这台 · FROM':'到这台 · TO';
  const sw=$('#swapBtn'),lock=!!srv||LN.pulling||LN.pushing;
  sw.classList.toggle('rev',rev);sw.disabled=lock;
  sw.title=lock?'正在传，传完才能换方向':push?'现在是「发过去」：把这台的备份发到另一台。点一下换成「拿过来」':'现在是「拿过来」：把另一台的备份拿到这台。点一下换成「发过去」';
  const kinds={L:(srv?(lnPeer(srv.id)||{}).kind:peer&&peer.kind)||'laptop',R:(st&&st.kind)||'laptop'};
  if(!MG.kinds||MG.kinds.L!==kinds.L||MG.kinds.R!==kinds.R||MG.kinds.rev!==rev){
    MG.kinds={...kinds,rev};
    $('#devL').innerHTML=devMarkup(PT.L,kinds.L,9);$('#devR').innerHTML=devMarkup(PT.R,kinds.R,11);setArcs();
  }
  mgRows();mgHint();
}
/** 舞台下面的说明：选好电脑和方向以后，要注意什么、传完还差哪一步。 */
function mgHint(){
  const el=$('#mgHint');if(!el)return;
  const peer=LN.sel&&lnPeer(LN.sel),n=peer?`「${peer.name}」`:'另一台';
  let t='';
  if(['idle','fail'].includes(MG.state)&&!LN.pulling&&!LN.pushing){
    if(!peer)t='先配对一台电脑：两台都打开会话方舟，一台点「配对新电脑」，另一台点「搜索附近的电脑」，输入 4 位配对码。';
    else if(MG.dir==='push')t=`发过去：${n}要开着会话方舟，并打开「允许其他电脑来同步」。这台会先自动备份一次，不用提前点备份。\n发过去的先进那台的备份库，再到那台的 Claude 或 Codex 页点「同步到这台」才会进去。点上面中间的箭头可以换成「拿过来」。`;
    else t=`拿过来：${n}要开着会话方舟，并打开「允许其他电脑来同步」。开始时它会先自动备份一次，不用提前点备份。\n拿到的先进这台的备份库，再到 Claude 或 Codex 页点「同步到这台」才会进去。点上面中间的箭头可以换成「发过去」。`;
  }
  el.textContent=t;el.classList.toggle('hide',!t);
}
/** 屏幕上的数据行：发送的一方满的，接收的一方随进度填满。 */
function mgRows(){
  const src=mgRev()?'#devR':'#devL',dst=mgRev()?'#devL':'#devR',n=Math.round(MG.pct*8);
  const recv=['transfer','merge','done','serve-send','push-merge'].includes(MG.state);
  $$(src+' .row').forEach(g=>g.setAttribute('opacity',1));
  $$(dst+' .row').forEach((g,i)=>g.setAttribute('opacity',MG.state==='done'?1:recv&&i<n?1:.22));
}
function mgProg(p){
  const el=$('#arcProg'),L=MG.lens[0]||1;
  el.style.strokeDasharray=`${(L*clamp(p)).toFixed(1)} ${L.toFixed(1)}`;
}
function mgFrame(t){
  [['tpA',0],['tpB',.4],['tpC',.75],['tpD',.2]].forEach(([id,ph],i)=>{const off=(((t*.02*(1+i*.15)+ph)%1.3)-.6)*100;$('#'+id).setAttribute('startOffset',(mgRev()?100-off-40:off).toFixed(2)+'%');});
  $('#arcDash').style.strokeDashoffset=((mgRev()?1:-1)*t*20*(1+MG.flow*3)).toFixed(1);
  const dt=Math.min(.1,Math.max(0,t-(MG.lastT||t)));MG.lastT=t;
  if(MG.flow>0){
    MG.ph+=dt*(.14+.55*MG.flow);
    const n=Math.round(5+13*MG.flow),paths=[$('#arcA'),$('#arcB'),$('#arcC')];
    MG.pk.forEach((g,i)=>{
      if(i>=n){if(g.style.opacity!=='0')g.style.opacity='0';return;}
      const k=i%3,u=((MG.ph*(1+k*.13))+i/n)%1,pt=paths[k].getPointAtLength(u*MG.lens[k]);
      g.setAttribute('transform',`translate(${pt.x.toFixed(1)} ${pt.y.toFixed(1)})`);g.style.opacity=(Math.sin(u*Math.PI)*.95).toFixed(2);
    });
  }else if(MG.pk.length&&MG.pk[0].style.opacity!=='0')MG.pk.forEach(g=>g.style.opacity='0');
  // 对方在备份自己：发送一方的屏幕闪；合并中：接收一方的光点一跳一跳
  const busySrc=MG.state==='prepare'||MG.state==='select'||MG.state==='serve-prep'||MG.state==='serve-select'||MG.state==='push-prep';
  $('#emit').setAttribute('r',busySrc?(14+6*Math.sin(t*6)).toFixed(1):MG.flow>0?(15+3*Math.sin(t*9)).toFixed(1):'14');
  $('#recv').setAttribute('r',MG.state==='merge'?(16+8*Math.abs(Math.sin(t*4))).toFixed(1):MG.flow>0?(14+3*Math.sin(t*9+1)).toFixed(1):'14');
  if(busySrc&&Math.floor(t*8)!==MG.blink){MG.blink=Math.floor(t*8);const r=mulberry32(MG.blink);$$((mgRev()?'#devR':'#devL')+' .row').forEach(g=>g.setAttribute('opacity',r()>.35?1:.2));}
}
const MG_TEXT={idle:'待命 · STANDBY',connect:'连接中 · CONNECTING',prepare:'对方正在备份自己 · PREPARING',choose:'挑要同步的内容 · CHOOSE',
  select:'对方在准备挑中的部分 · PACKING',transfer:'传输中 · TRANSFER',merge:'合进备份库 · MERGING',done:'完成 · DONE',fail:'没有完成 · FAILED',
  'serve-prep':'先给这台备份一次 · PREPARING','serve-wait':'对方在挑要同步的内容 · WAITING','serve-select':'准备挑中的部分 · PACKING','serve-send':'发送中 · SENDING','serve-done':'发送完成 · SENT',
  'push-prep':'先给这台备份一次 · PREPARING','push-choose':'挑要发过去的内容 · CHOOSE','push-wait':'等对方来拿 · WAITING','push-merge':'对方在合进它的备份库 · MERGING'};
/** 切换舞台状态：文字、动画、下面的卡片。 */
function mgSet(state,extra={}){
  MG.state=state;Object.assign(MG,extra);
  const flow={transfer:MG.flow||.25,'serve-send':.45}[state];MG.flow=flow||0;
  if(!['transfer','merge','done','serve-send','serve-done','push-merge'].includes(state))MG.pct=0;
  if(state==='done'||state==='serve-done'||state==='push-merge')MG.pct=1;
  const stg=$('#mgStage');stg.className='panel mg-stage st-'+state+(['connect','prepare','choose','select','transfer','merge','serve-prep','serve-wait','serve-select','serve-send','push-prep','push-choose','push-wait','push-merge'].includes(state)?' active':'')+(state==='done'||state==='serve-done'?' finished':'');
  const name=(MG.served&&MG.served.name)||'';
  $('#mgStatus').textContent=(state.startsWith('serve')&&name?`「${name}」`:'')+MG_TEXT[state];
  $('#mgPct').textContent=['transfer','merge','done','serve-send','serve-done'].includes(state)?(state==='serve-send'?(MG.sent?MG.sent+' 个文件':'…'):Math.round(MG.pct*100)+'%'):'';
  if(!['transfer','serve-send'].includes(state))$('#mgFile').textContent=extra.file||'';
  mgProg(MG.pct);mgRows();renderChan();mgHint();
}

/* ---------- 下面的卡片：Claude Code、Codex、文件、速率 ---------- */
function renderChan(){
  const P=MG.prog,cat=MG.cat,st=MG.state;
  const card=(key,name,col,cls)=>{
    let val='—',sub='',em='',pct=0;
    if(P&&['transfer','merge','done'].includes(st)){
      const p=P.parts&&P.parts[key];
      if(!p||!p.files&&!(MG.sel&&MG.sel[key]!=='none')){em='没选';val='—';sub='这次不同步';}
      else{pct=p.total?p.got/p.total:1;em=st==='merge'?'合并中':st==='done'?'已合进备份库':pct>=1?'已传完':'传输中';
        val=`${bytes(p.got).s}<small> / ${bytes(p.total).s}</small>`;sub=p.files?`${p.done||0} / ${p.files} 个文件要传`:'没变化，直接用本机的';}
    }else if(cat&&['choose','select','push-choose'].includes(st)){
      const c=cat[key],who=st==='push-choose'?'这台':'对方';em=MG.sel?(MG.sel[key]==='none'?'没选':MG.sel[key]==='all'?'全部':'部分'):'可选';
      val=c?`${c.n}<small> 条会话</small>`:'—';sub=c?`${who}备份里 · ${bytes(c.bytes).s}`:`${who}没有`;
    }else{
      em='待命';
      if(key==='claude'&&ST&&ST.status){val=`${ST.status.sessions.length}<small> 条会话</small>`;sub='这台的备份库';}
      else if(key==='codex'&&ST&&ST.codex&&ST.codex.backup){val=`${ST.codex.backup.visible||0}<small> 条会话</small>`;sub='这台的备份库';}
      else{val='—';sub='这台还没有备份';}
    }
    return `<div class="panel ch ${cls}"><div class="t"><i></i><span>${name}</span><em>${em}</em></div>
      <div class="val"><b>${val}</b></div><div class="sub">${esc(sub)}</div><div class="bar"><i style="width:${(clamp(pct)*100).toFixed(1)}%"></i></div></div>`;
  };
  let files='—',fsub='',mbps=0,eta=st==='prepare'?'等对方备份完':st==='choose'?'等你挑选':st==='merge'?'合并中':st==='done'?'完成':'等待另一台电脑';
  if(P&&['transfer','merge','done'].includes(st)){
    const d=(P.parts?(P.parts.claude.done||0)+(P.parts.codex.done||0):0);files=`${d}<small> / ${P.files||0}</small>`;fsub=P.all>P.files?`另有 ${P.all-P.files} 个没变化，直接用本机的`:'个文件要传';
    const sec=Math.max(.5,(Date.now()-LN.t0)/1000);mbps=(P.got||0)/1048576/sec;
    if(st==='transfer'&&mbps>0&&P.total>P.got)eta=`还要约 ${fmtSec((P.total-P.got)/1048576/mbps)}`;
  }else if(st.startsWith('push')&&st!=='push-merge'){files='—';fsub='还没开始发';eta=MG_TEXT[st].split(' · ')[0];
  }else if(st.startsWith('serve')||st==='push-merge'){files=`${MG.sent||0}<small> 个</small>`;fsub=st==='serve-send'?'正在发给对方':st==='serve-done'?'已经发完':'等对方开始拿';eta=MG_TEXT[st].split(' · ')[0];}
  $('#chan').innerHTML=card('claude','Claude Code','var(--cyan)','c-claude')+card('codex','Codex','var(--violet)','c-codex')
    +`<div class="panel ch c-files"><div class="t"><i></i><span>文件 · FILES</span></div><div class="val"><b>${files}</b></div><div class="sub">${esc(fsub)}</div></div>`
    +`<div class="panel speed"><div class="k">传输速率 · THROUGHPUT</div><b>${mbps.toFixed(1)}<u>MB/s</u></b><div class="eta">${esc(eta)}</div></div>`;
}
const fmtSec=s=>s<60?`${Math.ceil(s)} 秒`:s<3600?`${Math.ceil(s/60)} 分钟`:`${(s/3600).toFixed(1)} 小时`;
VIEWS.migrate={frame:mgFrame,enter(){mgRoles();renderChan();lnLoad().then(()=>{if(Date.now()-LN.scanAt>8000)lnScan(true);});}};

/* ---------- 局域网：开关、配对、搜索、同步 ---------- */
const LN={st:null,found:[],sel:null,scanning:false,scanAt:0,pulling:false,pushing:false,incoming:null,t0:0,pairWait:null};
function lnPeer(id){
  const p=(LN.st&&LN.st.peers||[]).find(x=>x.id===id),f=LN.found.find(x=>x.id===id);
  if(!p&&!f)return null;
  // name：界面上显示的名字（用户起的备注优先）；dev：它自己的电脑名
  const dev=(f&&f.name)||(p&&p.name)||'';
  return {id,name:(p&&p.note)||dev||'另一台电脑',dev,note:(p&&p.note)||'',host:(f&&f.host)||(p&&p.host),port:(f&&f.port)||(p&&p.port),paired:!!p,online:!!f,
    lastSync:p&&p.lastSync,kind:(f&&f.kind)||(p&&p.kind)||'',lastApps:p&&p.lastApps,v:f&&f.v,pairing:!!(f&&f.pairing)};
}
async function lnLoad(){try{LN.st=await call('lanState');}catch(e){LN.st=null;}lnRender();}
async function lnScan(quiet){
  if(LN.scanning)return;LN.scanning=true;$('#lnScan').disabled=true;$('#lnScan').textContent='搜索中…';
  try{
    LN.found=await call('lanDiscover');LN.scanAt=Date.now();LN.st=await call('lanState');
    if(!quiet&&!LN.found.length)toast('附近没找到','请确认另一台电脑打开了会话方舟，并打开了「允许其他电脑来同步」；两台要在同一个网络里','warn',7000);
  }catch(e){if(!quiet)toast('搜索失败',e.message,'warn',6000);}
  finally{LN.scanning=false;$('#lnScan').disabled=false;$('#lnScan').textContent='⟳ 搜索附近的电脑';lnRender();}
}
function lnRender(){
  const st=LN.st;
  if(!st){$('#lnPeers').innerHTML='<div class="ln-empty">读取中…</div>';return;}
  $('#lnSw').classList.toggle('on',st.enabled&&st.running);
  $('#lnDot').className='dot'+(st.running?' pulse':' amber');
  $('#lnTag').textContent=st.serving?`「${st.serving.name}」正在从这台同步`:st.enabled&&st.running?'允许其他电脑来同步 · 已打开':'允许其他电脑来同步';
  $('#lnMe').textContent=st.name;$('#meIco').innerHTML=devIcon(st.kind);
  $('#lnAddr').textContent=st.running?`${st.addresses.join('、')||'没有网络'} · 端口 ${st.port}`:'没打开开关：别的电脑找不到这台';
  const paired=(st.peers||[]).map(p=>lnPeer(p.id)).filter(Boolean).sort((a,b)=>(b.online-a.online)||((b.lastSync||0)-(a.lastSync||0)));
  const near=LN.found.filter(f=>!(st.peers||[]).some(p=>p.id===f.id)).map(f=>lnPeer(f.id)).filter(Boolean);
  if(LN.sel&&!paired.some(p=>p.id===LN.sel))LN.sel=null;
  if(!LN.sel){const d=paired.find(p=>p.online)||paired[0];if(d)LN.sel=d.id;}
  const ico=k=>`<svg class="pi" viewBox="0 0 40 30">${devIcon(k)}</svg>`;
  $('#lnPairedN').textContent=paired.length?paired.length+' 台':'';
  $('#lnPeers').innerHTML=paired.map(p=>`<div class="ln-p${p.id===LN.sel?' sel':''}${p.online?' online':''}" data-id="${esc(p.id)}">${ico(p.kind)}
    <div><b title="${esc(p.note?'备注「'+p.note+'」 · 它自己的名字「'+p.dev+'」':p.name)}">${esc(p.name)}${p.note&&p.dev&&p.dev!==p.note?`<em>${esc(p.dev)}</em>`:''}</b><small>${st.serving&&st.serving.id===p.id?'<i class="dot on"></i>正在从这台拿备份':`<i class="dot${p.online?' on':''}"></i>${p.online?'在线':'现在没找到'}${p.lastSync?' · 上次同步 '+ago(Date.now()-p.lastSync):' · 还没同步过'}`}</small></div>
    <button class="ln-x ln-ed" data-ren="${esc(p.id)}" title="改名：给这台电脑起个好认的名字（只在这台显示）">✎</button>
    <button class="ln-x" data-un="${esc(p.id)}" title="取消配对：取消以后两台都不能再互相拿备份，要重新配对">✕</button></div>`).join('')
    ||'<div class="ln-empty">还没有配对过的电脑。<br>两台都打开会话方舟：一台打开上面的开关、点「配对新电脑」；另一台点「搜索附近的电脑」，在「附近的电脑」里点「配对」，输入配对码。</div>';
  $('#lnNearN').textContent=near.length?near.length+' 台':'';
  $('#lnNear').innerHTML=near.map(p=>`<div class="ln-p" data-id="${esc(p.id)}">${ico(p.kind)}
    <div><b>${esc(p.name)}</b><small>${esc(p.host||'')}${p.v<2?' · 旧版本，要先更新':''}${p.pairing?' · 正在等配对':''}</small></div>
    <button class="btn sm" data-pair="${esc(p.id)}">配对</button></div>`).join('')
    ||`<div class="ln-empty sm">${LN.scanAt?'没找到还没配对的电脑':'点下面的「搜索附近的电脑」'}</div>`;
  $$('#lnPeers .ln-p').forEach(el=>el.onclick=ev=>{if(ev.target.closest('button'))return;LN.sel=el.dataset.id;SFX.tick();lnRender();});
  $$('#lnNear [data-pair]').forEach(b=>b.onclick=()=>lnPairWith(lnPeer(b.dataset.pair)));
  $$('#lnPeers [data-un]').forEach(b=>b.onclick=()=>lnUnpair(lnPeer(b.dataset.un)));
  $$('#lnPeers [data-ren]').forEach(b=>b.onclick=()=>lnRename(lnPeer(b.dataset.ren)));
  const sel=LN.sel&&lnPeer(LN.sel);
  const g=$('#mgGo');g.disabled=LN.pulling||LN.pushing||!sel||!!st.serving;
  g.textContent=LN.incoming?'正在接收…':LN.pulling?'同步中…':LN.pushing?'发送中…':st.serving?'这台正在发送…':!sel?'先配对一台电脑':MG.dir==='push'?`发到「${sel.name}」`:`从「${sel.name}」同步过来`;
  const nb=$('#lnBadge');if(st.serving||LN.pushing){nb.style.display='';nb.textContent='发送';}else if(LN.incoming){nb.style.display='';nb.textContent='接收';}else nb.style.display='none';
  mgRoles();
}
$('#lnSw').onclick=async()=>{
  const on=!(LN.st&&LN.st.enabled&&LN.st.running);SFX.tick();
  try{
    LN.st=await call('lanEnable',on);lnRender();
    if(on)toast('已打开','配对过的电脑现在可以来拿这台的备份，也可以把它的备份发到这台（只进这台的备份库）。第一次打开时，系统可能会问是否允许「会话方舟」接受网络连接、查找本地网络上的设备，请点允许','ok',9000);
  }catch(e){toast('没能打开',e.message,'warn',8000);await lnLoad();}
};
$('#lnPairBtn').onclick=async()=>{
  let r;
  try{r=await call('lanPairBegin');}catch(e){toast('没能开始配对',e.message,'warn',7000);return;}
  await lnLoad();
  const p=modal('配对新电脑','PAIRING',
    `<p>在另一台电脑上打开会话方舟 → 局域网同步 → 搜索附近的电脑，在「附近的电脑」里找到「<b>${esc(LN.st.name)}</b>」点「配对」，输入下面的配对码：</p>
     <div class="ln-code">${String(r.code).split('').map(d=>`<i>${esc(d)}</i>`).join('')}</div><p style="text-align:center;color:var(--dim)" id="lnLeft">10 分钟内有效 · 只能用一次</p>
     <div class="note">配对以后，两台可以互相拿备份、发备份（只要对方开着会话方舟、打开了开关）。收到的只进备份库，不动 Claude、Codex。不认识的电脑不要给它配对码；输错 5 次这个配对码就作废。</div>`,
    [{label:'取消',value:'cancel'}]);
  const me=MODAL;
  const timer=setInterval(()=>{
    const left=Math.max(0,r.expires-Date.now()),el=$('#lnLeft');
    if(el&&MODAL===me)el.textContent=`还剩 ${Math.floor(left/60000)} 分 ${Math.floor(left/1000)%60} 秒 · 只能用一次`;
    if(!left)me.close();
  },1000);
  let paired=false;
  LN.pairWait=()=>{paired=true;me.close();};
  await p;clearInterval(timer);LN.pairWait=null;
  if(!paired)call('lanPairCancel').catch(()=>{}); // 点了取消、按了 Esc、到时间了：这个配对码作废
  lnLoad();
};
async function lnPairWith(peer,manual=false){
  if(!peer&&!manual)return;
  const p=modal('输入配对码','PAIR',
    `${manual?`<p>另一台电脑的地址（在那台的局域网同步页左上角能看到，比如 192.168.1.8 和端口 47817）：</p><input class="ln-in" id="lnHost" placeholder="192.168.1.8:47817" spellcheck="false">`:`<p>和「<b>${esc(peer.name)}</b>」配对。</p>`}
     <p>在${manual?'那台电脑':'「'+esc(peer.name)+'」'}上点「配对新电脑」，把它显示的 <b>4 位数字</b>输进来：</p>
     <input class="ln-in pin" id="lnCode" placeholder="····" maxlength="4" inputmode="numeric" autocomplete="off" spellcheck="false">`,
    [{label:'取消',value:'no'},{label:'配对',primary:true,value:'yes'}]);
  const inp=$('#lnCode');
  if(inp){setTimeout(()=>(manual?$('#lnHost'):inp).focus(),60);
    inp.oninput=()=>{inp.value=inp.value.replace(/[０-９]/g,d=>String.fromCharCode(d.charCodeAt(0)-0xFEE0)).replace(/\D/g,'').slice(0,4);};
    inp.onkeydown=ev=>{if(ev.key==='Enter'){const b=$('#mA button[data-i="1"]');if(b)b.click();}};}
  const v=await p;
  if(v!=='yes')return;
  // 对话框关掉以后输入框还在（只是隐藏），值还能读到
  const code=($('#lnCode')||{}).value||'';
  if(!/^\d{4}$/.test(code)){toast('配对码不对','配对码是 4 位数字','warn',5000);return;}
  let host=peer&&peer.host,port=peer&&peer.port;
  if(manual){const m=/^\s*([0-9.]+|[A-Za-z0-9.-]+)\s*[:：]\s*(\d{2,5})\s*$/.exec(($('#lnHost')||{}).value||'');
    if(!m){toast('地址不对','要写成「IP:端口」，比如 192.168.1.8:47817','warn',6000);return;}host=m[1];port=+m[2];}
  if(!host||!port){toast('找不到它的地址','先点「搜索附近的电脑」','warn',6000);return;}
  try{const r=await call('lanPair',host,port,code);toast('配对成功',`已和「${r.name}」配对。以后在这台点「从「${r.name}」同步过来」就行`,'ok',7000);LN.sel=r.id;}
  catch(e){toast('没有配对',e.message,'warn',8000);}
  await lnScan(true);
}
$('#lnScan').onclick=()=>lnScan(false);
$('#lnManual').onclick=()=>lnPairWith(null,true);
async function lnUnpair(peer){
  if(!peer)return;
  const v=await modal('取消配对','UNPAIR',`<p>取消和「<b>${esc(peer.name)}</b>」的配对？</p><p>取消以后两台都不能再互相拿备份，要用的话重新配对一次就行。备份库里已经拿到的东西不受影响。</p>`,
    [{label:'不取消',value:'no'},{label:'取消配对',primary:true,value:'yes'}]);
  if(v!=='yes')return;
  try{LN.st=await call('lanUnpair',peer.id);if(LN.sel===peer.id)LN.sel=null;lnRender();}catch(e){toast('没有取消',e.message,'warn',6000);}
}

/** 给已配对的电脑起备注：只改这台上显示的名字，对方电脑上不变；留空就用它自己的名字。 */
async function lnRename(peer){
  if(!peer)return;
  const p=modal('给这台电脑改个名字','RENAME',
    `<p>起个自己好认的名字，比如「书房的 Mac mini」「公司笔记本」。只改<b>这台</b>上显示的名字，那台电脑上不变，也不影响配对和同步。</p>
     <p>它自己的名字是「<b>${esc(peer.dev||'另一台电脑')}</b>」。留空就用回这个。</p>
     <input class="ln-in name" id="lnNote" maxlength="24" autocomplete="off" spellcheck="false">`,
    [{label:'取消',value:'no'},{label:'保存',primary:true,value:'yes'}]);
  const inp=$('#lnNote');
  if(inp){inp.value=peer.note||'';inp.placeholder=peer.dev||'';
    setTimeout(()=>{inp.focus();inp.select();},60);
    inp.onkeydown=ev=>{if(ev.key==='Enter'&&!ev.isComposing){const b=$('#mA button[data-i="1"]');if(b)b.click();}};}
  const v=await p;
  if(v!=='yes')return;
  // 对话框关掉以后输入框还在（只是隐藏），值还能读到
  const note=(($('#lnNote')||{}).value||'').trim();
  if(note===(peer.note||''))return;
  try{LN.st=await call('lanRename',peer.id,note);lnRender();
    const now=lnPeer(peer.id);
    toast('改好了',note?`以后这台电脑显示为「${now?now.name:note}」`:`用回它自己的名字「${peer.dev}」`,'ok',4500);}
  catch(e){toast('没有改名',e.message,'warn',6000);}
}

/* ---------- 挑要同步的内容：整个 App、某几个项目、某几条对话 ---------- */
const APPS={claude:{name:'Claude Code',items:'sessions',unit:'条对话'},codex:{name:'Codex',items:'threads',unit:'条对话'}};
let PK=null;
function pkInit(prep){
  const cat=prep.catalog||{};
  const st={};
  for(const app of ['claude','codex']){
    const c=cat[app],ok=!!(c&&c.ok&&Array.isArray(c.projects));
    const groups=ok?c.projects:[];
    const chk=new Set(),pchk=new Set();
    for(const g of groups){for(const it of g[APPS[app].items]||[])chk.add(it.id);pchk.add(g.key);}
    const has=(prep.apps[app]||{}).files>0;
    const on=has&&(!prep.lastApps||prep.lastApps[app]!==false);
    st[app]={ok,groups,chk,pchk,glob:true,global:ok?c.global:null,has,on,bytes:(prep.apps[app]||{}).bytes||0,
      n:ok?groups.reduce((n,g)=>n+(g[APPS[app].items]||[]).length,0):null};
  }
  PK={prep,st,tab:st.codex.has&&!st.claude.has?'codex':'claude',q:'',open:new Set()};
  if(!st[PK.tab].has&&st.codex.has)PK.tab='codex';
}
/** 一个项目的勾选状态：all / some / none。 */
function pkGroupState(s,g,app){
  const items=g[APPS[app].items]||[];
  if(!items.length)return s.pchk.has(g.key)?'all':'none';
  const n=items.filter(i=>s.chk.has(i.id)).length;
  return n===0?'none':n===items.length&&s.pchk.has(g.key)?'all':'some';
}
/** 整理成发给主进程的格式：'all'、'none'，或者 {projects, sessions/threads, global}。 */
function pkSel(app){
  const s=PK.st[app];
  if(!s.on||!s.has)return 'none';
  if(!s.ok)return 'all';
  const projects=[],ids=[];let every=true;
  for(const g of s.groups){
    const k=pkGroupState(s,g,app);
    if(k==='all')projects.push(g.key);
    else{every=false;if(k==='some')for(const it of g[APPS[app].items]||[])if(s.chk.has(it.id))ids.push(it.id);}
  }
  if(every&&(s.glob||!s.global||!s.global.bytes))return 'all';
  if(!projects.length&&!ids.length&&!s.glob)return 'none';
  return {projects,[APPS[app].items]:ids,global:s.glob};
}
function pkStats(app){
  const s=PK.st[app],v=pkSel(app);
  if(v==='none')return {v,n:0,p:0,bytes:0};
  if(!s.ok)return {v,n:null,p:null,bytes:s.bytes};
  let n=0,p=0,b=0;
  for(const g of s.groups){const k=pkGroupState(s,g,app);if(k==='none')continue;
    const items=g[APPS[app].items]||[];
    if(k==='all'){n+=items.length;p++;b+=g.bytes;}else for(const it of items)if(s.chk.has(it.id)){n++;b+=it.bytes||0;}}
  if(s.glob&&s.global)b+=s.global.bytes||0;
  // 全部：按对方整个清单算（图片、数据库这些不归哪个项目的也算上）
  return {v,n,p,bytes:v==='all'?s.bytes:b};
}
function pkRender(){
  if(!PK||!$('#pkList'))return;
  const app=PK.tab,s=PK.st[app],q=PK.q.trim().toLowerCase();
  $$('#pkApps .pk-app').forEach(el=>{const a=el.dataset.app,x=PK.st[a],t=pkStats(a);
    el.classList.toggle('cur',a===app);el.classList.toggle('off',!x.on||!x.has);
    el.querySelector('.pk-c').className='pk-c '+(!x.has||!x.on?'none':t.v==='all'?'all':t.v==='none'?'none':'some');
    el.querySelector('small').textContent=!x.has?(PK.push?'这台没有这部分':'对方没有这部分'):!x.on?(PK.push?'这次不发':'这次不同步'):t.v==='all'?`全部 · ${x.n!=null?x.n+' 条 · ':''}${bytes(x.bytes).s}`:`已选 ${t.n} 条 · 约 ${bytes(t.bytes).s}`;});
  let h='';
  if(!s.has)h=`<div class="pk-msg">${PK.push?'这台':'对方'}的备份库里没有 ${APPS[app].name} 的会话。</div>`;
  else if(!s.ok)h=`<div class="pk-msg">${PK.prep.v<2?`「${esc(PK.prep.from)}」上的会话方舟是旧版本，只能整个 ${APPS[app].name} 一起同步。<br>把它也更新到最新版，就能挑项目、挑对话了。`:`这部分现在读不出会话列表（${PK.push?'这台':'那台'}的备份可能正在写），只能整个${PK.push?'发':'同步'}。`}<br><br>勾上上面的「${APPS[app].name}」就是全部同步。</div>`;
  else{
    for(const g of s.groups){
      const items=g[APPS[app].items]||[];
      const hit=!q||g.name.toLowerCase().includes(q)||(g.path||'').toLowerCase().includes(q)||items.some(i=>(i.title||'').toLowerCase().includes(q));
      if(!hit)continue;
      const k=pkGroupState(s,g,app),open=PK.open.has(g.key)||!!q;
      h+=`<div class="pk-g${open?' open':''}" data-k="${esc(g.key)}"><button class="pk-x" title="展开">▸</button><i class="pk-c ${k}" data-gk="${esc(g.key)}"></i>
        <b title="${esc(g.path||'')}">${esc(g.name)}</b><span class="pk-n">${items.length} ${APPS[app].unit}${g.hidden?` <u title="子任务、空会话等，左侧栏里看不到的；整个项目勾上时一起同步">+${g.hidden}</u>`:''}</span><em>${bytes(g.bytes).s}</em><time>${g.ms?ago(Date.now()-g.ms):''}</time></div>`;
      if(open){
        for(const it of items){
          if(q&&!(it.title||'').toLowerCase().includes(q)&&!g.name.toLowerCase().includes(q))continue;
          const tags=(it.archived?'<u>已归档</u>':'')+(it.subs?`<u title="同步时连子任务一起">+${it.subs} 子任务</u>`:'');
          h+=`<div class="pk-i" data-id="${esc(it.id)}" data-g="${esc(g.key)}"><i class="pk-c ${s.chk.has(it.id)?'all':'none'}"></i><span title="${esc(it.title)}">${esc(it.title)}</span><small class="pk-tg">${tags}</small><em>${bytes(it.bytes).s}</em><time>${it.ms?fmtStamp(it.ms):''}</time></div>`;
        }
      }
    }
    if(!h)h='<div class="pk-msg">没有找到对得上的项目或对话。</div>';
    if(s.global&&!q)h+=`<div class="pk-g pk-glob"><span class="pk-x"></span><i class="pk-c ${s.glob?'all':'none'}" data-glob="1"></i><b>全局设置</b><span class="pk-n">${esc(s.global.label||'')}</span><em>${bytes(s.global.bytes||0).s}</em><time></time></div>`;
  }
  $('#pkList').innerHTML=h;$('#pkList').classList.toggle('off',!s.on||!s.has);
  const a=pkStats('claude'),b=pkStats('codex');
  const part=(name,t)=>t.v==='none'?'':t.v==='all'?`${name} 全部`:`${name} ${t.p?t.p+' 个整项目、':''}${t.n} 条`;
  const txt=[part('Claude Code',a),part('Codex',b)].filter(Boolean).join('；');
  $('#pkSum').innerHTML=txt?`已选：${esc(txt)} · 约 <b>${bytes(a.bytes+b.bytes).s}</b>（没变的文件不用再传）`:`<span class="warn">还没选要${PK.push?'发':'同步'}的内容</span>`;
  const go=$('#mA button[data-i="1"]');if(go)go.disabled=!txt;
}
function pkBind(){
  $('#pkApps').onclick=ev=>{
    const el=ev.target.closest('.pk-app');if(!el)return;const a=el.dataset.app,x=PK.st[a];SFX.tick();
    if(ev.target.closest('.pk-c')){if(x.has)x.on=!x.on;}else PK.tab=a;
    pkRender();
  };
  $('#pkQ').oninput=ev=>{PK.q=ev.target.value;pkRender();};
  $('#pkAll').onclick=()=>pkSetAll(true);$('#pkNone').onclick=()=>pkSetAll(false);
  $('#pkList').onclick=ev=>{
    const app=PK.tab,s=PK.st[app];if(!s.ok||!s.on)return;
    const c=ev.target.closest('.pk-c');
    if(c&&c.dataset.glob){s.glob=!s.glob;SFX.tick();pkRender();return;}
    if(c&&c.dataset.gk!=null){
      const g=s.groups.find(x=>x.key===c.dataset.gk);if(!g)return;
      const on=pkGroupState(s,g,app)!=='all';
      for(const it of g[APPS[app].items]||[])on?s.chk.add(it.id):s.chk.delete(it.id);
      on?s.pchk.add(g.key):s.pchk.delete(g.key);SFX.tick();pkRender();return;
    }
    const row=ev.target.closest('.pk-i');
    if(row){const id=row.dataset.id,g=s.groups.find(x=>x.key===row.dataset.g);
      if(s.chk.has(id)){s.chk.delete(id);if(g)s.pchk.delete(g.key);}
      else{s.chk.add(id);if(g&&(g[APPS[app].items]||[]).every(i=>s.chk.has(i.id)))s.pchk.add(g.key);}
      SFX.tick();pkRender();return;}
    const gr=ev.target.closest('.pk-g');
    if(gr&&!gr.classList.contains('pk-glob')){const k=gr.dataset.k;PK.open.has(k)?PK.open.delete(k):PK.open.add(k);pkRender();}
  };
}
function pkSetAll(on){
  const app=PK.tab,s=PK.st[app];if(!s.has)return;
  s.on=true;
  for(const g of s.groups){for(const it of g[APPS[app].items]||[])on?s.chk.add(it.id):s.chk.delete(it.id);on?s.pchk.add(g.key):s.pchk.delete(g.key);}
  s.glob=on;SFX.tick();pkRender();
}
/** 弹出挑选框。push：挑这台要发过去的（目录是这台自己的）。返回挑好的内容，取消返回 null。 */
async function lnPick(prep,push=false){
  pkInit(prep);PK.push=push;
  const appCard=a=>`<button class="pk-app" data-app="${a}"><i class="pk-c all"></i><b>${APPS[a].name}</b><small></small></button>`;
  const p=modal(push?`发哪些到「${prep.to}」？`:`从「${prep.from}」同步哪些？`,'CHOOSE',
    `${push?`<p>挑好以后发过去，<b>合进「${esc(prep.to)}」的备份库</b>：两边的会话都留着，同一条取较新的。只动那台的备份库，不动那台的 Claude、Codex；到那台上点「同步到这台」才会进去。</p>`
      :'<p>挑好以后传过来，<b>合进这台的备份库</b>：两边的会话都留着，同一条取较新的。只动这台的备份库，不动这台的 Claude、Codex；拿到以后再决定要不要同步进来。</p>'}
     <div class="pk-apps" id="pkApps">${appCard('claude')}${appCard('codex')}</div>
     <div class="pk-tools"><label class="search"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg><input id="pkQ" placeholder="搜索项目、对话标题…" spellcheck="false"></label>
       <button class="btn sm" id="pkAll">全选</button><button class="btn sm" id="pkNone">全不选</button></div>
     <div class="pk-list" id="pkList"></div>
     <div class="pk-sum" id="pkSum"></div>`,
    [{label:'取消',value:'no'},{label:push?'开始发送':'开始同步',primary:true,value:'yes'}],{cls:'wide'});
  PK.modal=MODAL;
  pkBind();pkRender();
  const v=await p;
  if(v!=='yes'||!PK){PK=null;return null;}
  const sel={claude:pkSel('claude'),codex:pkSel('codex')};
  MG.sel={claude:typeof sel.claude==='string'?sel.claude:'some',codex:typeof sel.codex==='string'?sel.codex:'some'};
  PK=null;
  return sel.claude==='none'&&sel.codex==='none'?null:sel;
}

/** 目录里每个 App 有几条会话、多大（给下面的卡片用）。 */
function lnCounts(prep){
  const c=prep.catalog||{},cnt=a=>{const x=c[a];return x&&x.ok?{n:x.projects.reduce((n,g)=>n+(g[APPS[a].items]||[]).length,0),bytes:prep.apps[a].bytes}:prep.apps[a].files?{n:'—',bytes:prep.apps[a].bytes}:null;};
  return {claude:cnt('claude'),codex:cnt('codex')};
}
/** 拿过来：从另一台拿它的最新备份，合进这台的备份库。 */
async function lnPull(){
  const peer=LN.sel&&lnPeer(LN.sel);if(!peer||!peer.paired||LN.pulling||LN.pushing)return;
  LN.pulling=true;MG.prog=null;MG.cat=null;MG.sel=null;lnRender();SFX.whoosh();
  mgSet('connect');
  let prep;
  try{prep=await call('lanPrepare',peer.id);}
  catch(e){LN.pulling=false;mgSet('fail');lnRender();toast('连不上',e.message,'warn',10000);return;}
  MG.cat=lnCounts(prep);
  mgSet('choose');
  if(!prep.apps.claude.files&&!prep.apps.codex.files){
    call('lanCancel').catch(()=>{});LN.pulling=false;mgSet('idle');lnRender();
    toast('对方没有可同步的内容',`「${prep.from}」的备份库里还没有 Claude 或 Codex 的备份`,'warn',8000);return;
  }
  const sel=await lnPick(prep);
  if(!sel){call('lanCancel').catch(()=>{});LN.pulling=false;mgSet('idle');lnRender();return;}
  LN.t0=Date.now();mgSet('select');
  try{
    const r=await call('lanPull',sel);
    LN.pulling=false;mgSet('done');SFX.ok&&SFX.ok();
    await refresh();await lnLoad();
    lnReceived(r).catch(()=>{}); // 不等它：这次局域网同步已经做完了，「传输完成」框上的「去…同步到这台」要能直接开始
  }catch(e){
    LN.pulling=false;mgSet('fail');lnRender();
    toast('同步没有完成',e.message,'warn',10000);
  }
}
/** 一次传输合进了几条（对话框中间那排大数字）。 */
const lnBig=r=>{const cx=r.codex,cl=r.claude;return `<div class="big"><div><b>${cx?cx.added:'—'}</b>Codex 新会话</div><div><b>${cx?cx.updated:'—'}</b>Codex 更新</div><div><b>${cl?cl.files:'—'}</b>Claude 新/更新文件</div></div>`;};
const lnWhere=r=>[r.claude&&'<b>Claude</b>',r.codex&&'<b>Codex</b>'].filter(Boolean).join(' 或 ')||'<b>Claude</b> 或 <b>Codex</b>';
/** 这次真正合进备份库的：Claude 几个文件、Codex 几条会话。 */
const lnNew=r=>({cl:r.claude?r.claude.files||0:0,cx:r.codex?(r.codex.added||0)+(r.codex.updated||0):0});
/** 这台收完了（自己去拿的，或者对方发过来的）：说清楚还差一步，到 Claude / Codex 页点「同步到这台」。 */
async function lnReceived(r){
  const some=r.sel&&(r.sel.claude==='some'||r.sel.codex==='some'),n=lnNew(r);
  if(!n.cl&&!n.cx){
    const msg=`「${r.from}」${some?'挑中的部分':'备份库里的'}，这台的备份库都已经有了（或者这台的更新），这次没有合进新内容。`;
    if(MODAL){toast('传输完成',msg,'ok',9000);return;}
    await modal('传输完成','RECEIVED',`<p>${esc(msg)}</p>${lnBig(r)}<div class="note">要是这台的 Claude、Codex 里还缺会话，到 ${lnWhere(r)} 页点「同步到这台」看看：备份库里比这台新的会合进来，原有的都留着。</div>`,[{label:'知道了',primary:true,value:'ok'}]);
    return;
  }
  const html=`<p>已经把「${esc(r.from)}」${some?'挑中的部分':'的备份'}合进这台的<b>备份库</b>。传了 <b>${r.downloaded}</b> 个文件（${bytes(r.bytes).s}），${r.cloned} 个没变的直接用本机的。</p>
     ${lnBig(r)}
     <div class="note"><b>还差一步：</b>现在这些会话在这台的备份库里，还没进这台的 Claude、Codex。请到 ${lnWhere(r)} 页面点「同步到这台」。这台原有的会话都留着、不会丢，同一条取较新的。</div>`;
  if(MODAL){toast('传输完成',`「${r.from}」的备份已经合进这台的备份库。还差一步：到 Claude 或 Codex 页点「同步到这台」`,'ok',15000);return;}
  // 按钮：哪边合进来的多，哪边是主按钮（主按钮在最右）
  const bt=[];if(r.claude)bt.push({label:'去 Claude 同步到这台',value:'claude',n:n.cl});if(r.codex)bt.push({label:'去 Codex 同步到这台',value:'codex',n:n.cx});
  bt.sort((a,b)=>a.n-b.n);if(bt.length)bt[bt.length-1].primary=true;
  const act=await modal('传输完成','RECEIVED',html,[{label:'以后再说',value:'no'},...bt]);
  if(act==='codex'){go('codex');cxGo();}
  else if(act==='claude'){go('sync');VIEWS.sync.primary&&VIEWS.sync.primary();}
}
/** 发过去：这台先备份、挑好要发的，再请对方来拿（对方拿完合进它的备份库才回话）。 */
async function lnPush(){
  const peer=LN.sel&&lnPeer(LN.sel);if(!peer||!peer.paired||LN.pulling||LN.pushing)return;
  LN.pushing=true;MG.prog=null;MG.cat=null;MG.sel=null;MG.sent=0;lnRender();SFX.whoosh();
  mgSet('connect');
  let prep;
  try{prep=await call('lanOffer',peer.id);}
  catch(e){LN.pushing=false;mgSet('fail');lnRender();toast('发不过去',e.message,'warn',10000);return;}
  MG.cat=lnCounts(prep);
  mgSet('push-choose');
  if(!prep.apps.claude.files&&!prep.apps.codex.files){
    call('lanOfferCancel').catch(()=>{});LN.pushing=false;mgSet('idle');lnRender();
    toast('这台没有可以发的内容','这台的备份库里还没有 Claude 或 Codex 的备份','warn',8000);return;
  }
  const sel=await lnPick(prep,true);
  if(!sel){call('lanOfferCancel').catch(()=>{});LN.pushing=false;mgSet('idle');lnRender();return;}
  LN.t0=Date.now();mgSet('push-wait');
  try{
    const r=await call('lanPush',sel);
    LN.pushing=false;MG.serving=null;mgSet('serve-done');SFX.ok&&SFX.ok();await lnLoad();
    const some=r.sel&&(r.sel.claude==='some'||r.sel.codex==='some'),n=lnNew(r);
    if(!n.cl&&!n.cx){
      await modal('传输完成','SENT',`<p>「${esc(r.to)}」的备份库里本来就有这些（或者比这台的还新），这次没有合进新内容。那台什么都没变。</p>${lnBig(r)}`,[{label:'知道了',primary:true,value:'ok'}]);
      return;
    }
    await modal('传输完成','SENT',
      `<p>已经把这台${some?'挑中的部分':'的备份'}发到「${esc(r.to)}」，合进了它的<b>备份库</b>。传了 <b>${r.downloaded}</b> 个文件（${bytes(r.bytes).s}），${r.cloned} 个那台本来就有。</p>
       ${lnBig(r)}
       <div class="note"><b>还差一步：</b>到「${esc(r.to)}」上打开会话方舟，在 ${lnWhere(r)} 页点「同步到这台」，这些会话才会出现在那台的 Claude、Codex 里。那台原有的会话都留着、不会丢。</div>`,
      [{label:'知道了',primary:true,value:'ok'}]);
  }catch(e){
    // UNSURE：对方已经来拿了、之后连接断了，对方可能照样收完了：舞台回到待命，不显示「没有完成」
    LN.pushing=false;MG.serving=null;mgSet(e.code==='UNSURE'?'idle':'fail');lnRender();
    toast(e.code==='UNSURE'?'不知道发完没有':'没有发完',e.message,'warn',e.code==='UNSURE'?20000:10000);
  }
}
$('#mgGo').onclick=()=>MG.dir==='push'?op('发到另一台',lnPush):op('局域网同步',lnPull);
$('#swapBtn').onclick=()=>{
  if(MG.serving||LN.pulling||LN.pushing)return;
  MG.dir=MG.dir==='push'?'pull':'push';SFX.tick();
  if(['done','fail','serve-done'].includes(MG.state))mgSet('idle');
  lnRender();
};
if(ARK){
  ARK.onProgress(p=>{
    if(p.op!=='lan')return;
    if(p.phase==='connect')mgSet('connect');
    else if(p.phase==='offer')mgSet('push-prep');
    else if(p.phase==='prepare')mgSet('prepare');
    else if(p.phase==='select')mgSet('select');
    else if(p.phase==='transfer'){
      MG.prog=p;const got=p.got||0,total=p.total||0,sec=Math.max(.5,(Date.now()-LN.t0)/1000),mbps=got/1048576/sec;
      MG.pct=total?got/total:1;
      MG.flow=clamp(.2+Math.log10(1+mbps)/2.2);
      if(MG.state!=='transfer')mgSet('transfer');
      $('#pkts').setAttribute('class',p.part==='codex'?'pk-codex':'pk-claude');
      $('#mgPct').textContent=Math.round(MG.pct*100)+'%';
      if(p.file)$('#mgFile').textContent=p.file.split('/').slice(-2).join('/');
      mgProg(MG.pct);mgRows();
      const now=Date.now();if(!MG.chanAt||now-MG.chanAt>250){MG.chanAt=now;renderChan();}
    }else if(p.phase==='merge'){if(p.parts&&MG.prog)MG.prog.parts=p.parts;MG.pct=1;mgSet('merge');}
  });
  if(ARK.onLan)ARK.onLan(ev=>{
    if(ev.type==='paired'){if(LN.pairWait)LN.pairWait();toast('配对成功',`「${ev.peer.name}」已经和这台配对`,'ok',7000);}
    else if(ev.type==='serving'){
      MG.serving=ev.peer;MG.served=ev.peer;
      if(ev.phase==='backup'){MG.sent=0;mgSet('serve-prep');toast('有电脑来同步',`「${ev.peer.name}」正在从这台拿备份：先给这台备份一次`,'info',6000);}
      else if(ev.phase==='choose')mgSet(LN.pushing?'push-wait':'serve-wait');
      else if(ev.phase==='select')mgSet('serve-select');
      else if(ev.phase==='send')mgSet('serve-send');
      mgRoles();
    }
    else if(ev.type==='file'){if(MG.serving){MG.sent=ev.n||((MG.sent||0)+1);if(MG.state!=='serve-send')mgSet('serve-send');$('#mgPct').textContent=MG.sent+' 个文件';$('#mgFile').textContent=String(ev.rel||'').split('/').slice(-2).join('/');
      const now=Date.now();if(!MG.chanAt||now-MG.chanAt>300){MG.chanAt=now;renderChan();}}return;}
    else if(ev.type==='served'){
      if(typeof ev.n==='number')MG.sent=ev.n;
      mgSet(ev.ok?(LN.pushing?'push-merge':'serve-done'):'idle');
      if(!LN.pushing){ // 发过去的那次：等对方合并完，由 lnPush 一起说
        if(ev.ok)toast('发送完成',`「${ev.peer.name}」已经拿到这台的备份`,'ok',6000);
        else toast('对方没有同步',`「${ev.peer.name}」取消了这次同步，或者太久没动静自动结束了。这台什么都没改`,'info',6000);
      }
      if(!ev.ok){MG.serving=null;mgRoles();}
      setTimeout(()=>{if(MG.state==='serve-done'){MG.serving=null;mgSet('idle');mgRoles();}},6000);
    }
    else if(ev.type==='incoming'){
      // 另一台点了「发到…」：这台自己去它那里拿（和点「从…同步过来」一样，只是它已经挑好了）
      MG.dir='pull';MG.serving=null;LN.sel=ev.peer.id;LN.pulling=true;LN.incoming=ev.peer;LN.t0=Date.now();
      MG.prog=null;MG.cat=null;MG.sel=ev.sel||null;mgSet('connect');
      toast('有电脑发来备份',`「${ev.peer.name}」正在把它的备份发到这台：只合进这台的备份库，不动这台的 Claude、Codex`,'info',8000);
    }
    else if(ev.type==='received'){
      LN.pulling=false;LN.incoming=null;
      if(ev.ok){mgSet('done');SFX.ok&&SFX.ok();refresh().catch(()=>{}).then(()=>lnReceived(ev.result));}
      else{mgSet('fail');toast('没有收完',`「${ev.peer.name}」发来的备份没有收完：${ev.message||'出错了'}`,'warn',10000);}
    }
    else if(ev.type==='expired'){if(PK&&PK.modal)PK.modal.close();toast('等太久了','这次同步已经取消（30 分钟没开始）。要同步的话重新点一次','warn',8000);}
    lnLoad();
  });
}

/* ============================================================
   03 Codex：几台电脑的会话合在一起，备份 / 同步
   ============================================================ */
const CX={busy:false,acc:0,total:0,n:0,items:0};
const cxOk=()=>ST&&ST.codex&&!ST.codex.error;
/** 这台电脑和备份库差多少：给顶部中间那块、导航角标用。 */
function cxRelay(){
  if(!ST||!ST.codex)return {k:'none',badge:null,text:'读取中…'};
  if(ST.codex.error)return {k:'err',badge:'出错',cls:'warn',text:`读取 Codex 数据出错：<b>${esc(ST.codex.error.message)}</b>`};
  const c=ST.codex,b=c.backup,L=c.live,y=c.sync||{toHere:0,toVault:0};
  if(!b&&!L.exists)return {k:'none',badge:null,text:'这台电脑上没有 Codex 的数据，<br>备份库里也还没有。'};
  if(!b)return {k:'nobackup',badge:'未备份',cls:'warn',dir:1,text:'<b>还没有备份过</b><br>点右上角「同步到这台」或「只备份」'};
  if(b.incomplete)return {k:'incomplete',badge:'未完成',cls:'warn',dir:1,text:'<b>上次备份没做完</b><br>再备份一次'};
  if(y.vanished)return {k:'vanished',badge:'待确认',cls:'warn',dir:-1,text:`<b>这台一下少了 ${y.vanished} 条会话</b><br>备份库里都在 · 点「同步到这台」时会问你要不要加回来`};
  if(y.toHere&&y.toVault)return {k:'both',badge:'可同步',cls:'warn',dir:-1,text:`<b>两边都有新内容</b><br>备份里 ${y.toHere} 条、这台 ${y.toVault} 条 · 点「同步到这台」合在一起`};
  if(y.toHere)return {k:'pending',badge:'可同步',cls:'warn',dir:-1,text:`<b>备份里有 ${y.toHere} 条会话这台没有或更新</b><br>点「同步到这台」接着聊`};
  if(y.toVault)return {k:'here',badge:'待备份',cls:'warn',dir:1,text:`<b>这台有 ${y.toVault} 条新内容还没备份</b><br>${esc(b.time.slice(5,16))} 备份过 · 换电脑前再备份一次`};
  return {k:'synced',badge:'已同步',cls:'ok',dir:0,text:`<b>这台和备份库一致</b><br>${esc(b.time.slice(5,16))} · ${ago(Date.now()-parseTime(b.time))}`};
}
function cxLink(r){
  const col=r.cls==='warn'?PAL.am:r.cls==='ok'?PAL.gr:PAL.faint;
  const flow=r.dir?`<path class="cxflow" d="${r.dir>0?'M46 75 Q120 18 194 75':'M194 75 Q120 18 46 75'}" fill="none" stroke="${col}" stroke-width="2" style="filter:drop-shadow(0 0 6px ${col})"/>
    <circle r="4" fill="#fff" style="filter:drop-shadow(0 0 6px ${col})"><animateMotion dur="1.8s" repeatCount="indefinite" path="${r.dir>0?'M46 75 Q120 18 194 75':'M194 75 Q120 18 46 75'}"/></circle>`:'';
  $('#cxLinkSvg').innerHTML=`
    <path d="M46 75 Q120 18 194 75" fill="none" stroke="rgba(${PAL.lnr},.14)" stroke-width="1.2"/>
    ${flow}
    <g transform="translate(46 92)" stroke="#3ce8ff" fill="none" stroke-width="1.5"><rect x="-22" y="-16" width="44" height="28" rx="3"/><path d="M-28 16h56"/></g>
    <text x="46" y="136" text-anchor="middle" fill="#7d98ad" style="font:10px var(--mono)">THIS MAC</text>
    <g transform="translate(194 92)" stroke="#a46bff" fill="none" stroke-width="1.5"><ellipse cx="0" cy="-12" rx="20" ry="6"/><path d="M-20 -12v22c0 3.3 9 6 20 6s20-2.7 20-6v-22"/><path d="M-20 -1c0 3.3 9 6 20 6s20-2.7 20-6"/></g>
    <text x="194" y="136" text-anchor="middle" fill="#7d98ad" style="font:10px var(--mono)">VAULT</text>`;
  const st=$('#cxState');st.className='cx-state'+(r.cls?' '+r.cls:'');st.innerHTML=r.text;
}
function renderCodex(){
  if(!ST)return;
  const r=cxRelay();cxLink(r);
  if(!cxOk()){$('#cxHereB').innerHTML=`<div class="empty">${ST.codex?esc(ST.codex.error.message):'读取中…'}</div>`;$('#cxVaultB').innerHTML='';$('#cxBody').innerHTML='';return;}
  const c=ST.codex,b=c.backup,L=c.live;
  $('#cxHereTag').classList.toggle('off',!L.exists);$('#cxHereTag').textContent=L.exists?'LIVE':'EMPTY';
  $('#cxHereB').innerHTML=L.exists?`<div class="cx-big"><b>${L.visible}</b><u>条会话</u></div>
    <div class="kv"><span>最近</span><b title="${esc(L.latest?L.latest.title:'')}">${L.latest?esc(L.latest.title):'—'}</b>
    <span>时间</span><b>${L.latest?fmtStamp(L.latest.ms)+' · '+ago(Date.now()-L.latest.ms):'—'}</b>
    <span>数据</span><b>${bytes(L.bytes).s} · 含子任务 ${L.total} 条</b><span>电脑</span><b>${esc(c.me.name)}</b></div>`
    :`<div class="empty">这台电脑上还没有 Codex 的数据。<br>可以把备份同步过来。</div>`;
  $('#cxVaultTag').classList.toggle('off',!b);$('#cxVaultTag').textContent=b?'SAVED':'EMPTY';
  $('#cxVaultB').innerHTML=b?`<div class="cx-big"><b>${b.visible}</b><u>条会话</u></div>
    <div class="kv"><span>来自</span><b title="${esc(((ST.codex.sync||{}).machines||[]).map(m=>m.name).join('、'))}">${esc(((ST.codex.sync||{}).machines||[]).map(m=>m.name).join('、')||b.machine.name)}</b>
    <span>时间</span><b>${esc(b.time.slice(0,16))} · ${ago(Date.now()-parseTime(b.time))}</b>
    <span>大小</span><b>${bytes(b.bytes).s} · 含子任务 ${b.total} 条</b><span>版本</span><b>${esc(b.codexVersion||'—')}</b></div>`
    :`<div class="empty">还没有 Codex 的备份。</div>`;
  $('#cxRestore').disabled=!(b||L.exists)||CX.busy;$('#cxBackup').disabled=!L.exists||CX.busy;
  renderCxCats();
  const T=c.threads;
  $('#cxCount').innerHTML=`<b>${T.length}</b> 条`;
  $('#cxBody').innerHTML=T.slice(0,400).map((t,n)=>`<div class="trow cx" style="animation-delay:${Math.min(n,20)*30}ms" title="${esc(t.title)}">
    <div class="tt">${t.pinned?'<span class="star">★</span>':''}<span>${esc(t.title||'未命名')}</span></div>
    <span class="mono" title="${esc(t.cwd)}">${esc(basename(t.cwd)||'—')}</span><span class="mono">${esc(t.model||'—')}</span>
    <span class="mono">${ago(Date.now()-t.ms)}</span><span class="okb">已备份</span></div>`).join('')
    ||`<div class="empty">${b?'备份里没有会话。':'备份以后，这里会列出备份里的全部 Codex 会话。'}</div>`;
}
const cxCatColor=k=>({list:PAL.cy,chat:PAL.ix,memory:PAL.gr,skills:PAL.am,config:PAL.vi,media:PAL.pk,other:PAL.dim})[k]||PAL.dim;
const CXCAT_DEFAULT=[['list','会话列表与项目'],['chat','聊天正文'],['memory','记忆'],['skills','技能与规则'],['config','配置'],['media','图片与附件']];
function renderCxCats(){
  const b=cxOk()&&ST.codex.backup,cats=b?b.categories:CXCAT_DEFAULT.map(([key,name])=>({key,name,bytes:0,files:0,items:[]}));
  const max=Math.max(1,...cats.map(x=>x.bytes));
  $('#cxCatSum').innerHTML=b?`<b>${cats.length}</b> 类 · ${bytes(b.bytes).s}`:'还没有备份';
  $('#cxCats').innerHTML=cats.map(x=>{const col=cxCatColor(x.key);
    const note=x.key==='list'&&b?`${b.visible} 条会话`:x.key==='skills'||x.key==='memory'?`${x.itemCount||0} 项`:`${x.files} 个文件`;
    return `<div class="cx-cat${x.files?'':' empty'}" data-k="${x.key}" style="color:${col}"><i></i><b>${esc(x.name)}<small>${b?esc(note):''}</small></b><em>${b?bytes(x.bytes).s:'—'}</em>
      <div class="bar"><i style="width:${(x.bytes/max*100).toFixed(1)}%;background:${col}"></i></div></div>`;}).join('');
  $$('#cxCats .cx-cat').forEach(el=>el.onclick=()=>{if(!el.classList.contains('empty'))openCxCat(el.dataset.k);});
}
async function openCxCat(key){
  const b=ST.codex.backup,x=b.categories.find(c=>c.key===key);if(!x)return;
  const root=ST.codex.vault+'/codex/';
  const v=await modal(x.name,'CATEGORY · '+key.toUpperCase(),
    `<p>${esc(x.desc)}。共 <b>${x.files}</b> 个文件，<b>${bytes(x.bytes).s}</b>，来自 ${esc(b.machine.name)} 在 ${esc(b.time.slice(0,16))} 的备份。</p>
     <div class="cx-items">${x.items.map(it=>`<div class="cx-it"><span title="${esc(it.name)}">${esc(it.name)}</span><em>${it.files>1?it.files+' 个文件':''}</em><em>${bytes(it.bytes).s}</em></div>`).join('')}
     ${x.itemCount>x.items.length?`<div class="cx-it"><span>…还有 ${x.itemCount-x.items.length} 项</span><em></em><em></em></div>`:''}</div>
     <div class="note">这里只是查看。Codex 的各部分互相关联（会话列表要和聊天正文对得上），所以同步时按「整条会话」合并，不单独同步某一类。</div>`,
    [{label:IS_MAC?'在访达中显示':'在文件夹中显示',value:'reveal'},{label:'关闭',primary:true,value:'ok'}]);
  if(v==='reveal'&&x.items[0])call('reveal',root+x.items[0].name).catch(()=>{});
}
function cxProg(on,label,pct){
  $('#cxProg').classList.toggle('run',!!on);
  if(label!=null)$('#cxPl').textContent=label;
  if(pct!=null)$('#cxBar').style.width=clamp(pct,0,100)+'%';
}
if(ARK)ARK.onProgress(p=>{
  if(!CX.busy)return; // 总览上的「全部备份」「全部同步」也会发这些：只有 Codex 页自己在做时才画进度
  if(p.op==='codexBackup'){
    if(p.phase==='db')cxProg(true,'快照数据库 · '+p.file,null);
    else if(p.phase==='copy'){CX.acc+=p.bytes||0;cxProg(true,'复制 · '+p.file,Math.min(95,4+CX.acc/Math.max(1,CX.total)*96));}
  }else if(p.op==='codexRestore'&&p.phase==='restore'){CX.n++;cxProg(true,'合并 · '+p.file,Math.min(95,CX.n/Math.max(1,CX.items)*100));}
});
/** 等 Codex（ChatGPT）完全退出。返回 true = 已退出，false = 用户取消。 */
async function waitCodexQuit(what){
  let run=await call('codexRunning');if(!run.length)return true;
  const quitKey=IS_MAC?'按 ⌘Q，或点屏幕最上面菜单栏的「ChatGPT → 退出 ChatGPT」':'在屏幕右下角托盘的 ChatGPT 图标上点右键，选「退出」';
  let cancelled=false;
  const p=modal('请先关掉 ChatGPT App','WAITING',
    `<p>${esc(what)}之前，要先把 <b>ChatGPT 桌面 App 整个关掉</b>：${quitKey}。终端里开着的 codex 也要关掉。</p>
     <p>这只是关掉程序，<b>不是退出登录</b>，下次打开还是你的账号。只点窗口的关闭按钮不够，App 还会在后台开着。</p>
     <p>Codex 开着的时候一直在写它的数据库，这时合并会和它打架。所以它关掉之前，这里什么都不写。</p>
     <div class="note">还在运行：${run.slice(0,4).map(esc).join('、')}</div>
     <div class="wait"><i class="spin"></i>正在等它关掉，关掉后自动继续。点「取消」就什么都不写。</div>`,
    [{label:'取消',value:'cancel'}]).then(v=>{cancelled=true;return v;});
  const me=MODAL;
  while(!cancelled){await sleep(1200);if(cancelled)break;run=await call('codexRunning');if(!run.length){if(cancelled)break;me.close();await sleep(400);return true;}}
  await p;return false;
}
/** 这台 Codex 一下少了很多条（重装系统后先开了 ChatGPT、时间机器恢复了旧数据……）：问用户是数据没了，还是自己删的。
 *  返回 'lost'（数据没了：不算删除，同步时加回来）/ 'mine'（自己删的：照删除算）/ null（以后再说：这次先不加回来，下次同步再问）。 */
/** 这台的 Codex 数据库格式比备份那台旧几个小版本：照样同步，提醒一句。 */
function cxOlderNote(plan){
  const o=(plan&&plan.olderLocal)||[];if(!o.length)return '';
  return `<p class="note">这台的 ChatGPT（Codex）比备份那台旧一点（${o.map(x=>`${esc(x.rel)} 版本 ${x.mine}，那台是 ${x.theirs}`).join('；')}）。照样能同步，会话都会合进来；只是新版本才有的少数附加信息这次先不带过来，备份库里还留着。以后把这台的 ChatGPT 更新到最新版就好。</p>`;
}
async function cxVanishAsk(list,at,upTo){
  if(!list||!list.length)return null;
  const rows=`<ul class="newer">${list.slice(0,12).map(t=>`<li>${esc(t.title||'未命名')}${t.archived?'（已归档）':''} · ${fmtStamp(t.ms)}</li>`).join('')}${list.length>12?`<li>…还有 ${list.length-12} 条</li>`:''}</ul>`;
  const v=await modal('这台的 Codex 一下少了很多会话','CHECK',
    `<p>和上次备份比，这台电脑上的 Codex 少了 <b>${list.length}</b> 条会话${at?`（${esc(String(at).slice(5,16))} 备份时发现的）`:''}。它们都还在备份库里，<b>没有丢</b>。</p>
     <div class="note">${rows}</div>
     <p>是你在 ChatGPT 里自己删的，还是数据没了（比如重装了系统、用时间机器恢复了旧数据）？</p>
     <ul><li><b>数据没了</b>：同步到这台时把它们加回来。</li>
       <li><b>是我自己删的</b>：以后不再同步回这台；别的电脑上没有的，也不会同步过去（之后在别处接着聊过的除外）。</li>
       <li><b>以后再说</b>：这次先不加回来，下次同步时再问。</li></ul>`,
    [{label:'以后再说',value:null},{label:'是我自己删的',value:'mine'},{label:'数据没了，加回来',primary:true,value:'lost'}]);
  if(!v)return null;
  try{await call('codexVanish',v,upTo||null);}catch(e){toast('没有记下',e.message,'warn',7000);return null;}
  toast('记下了',v==='lost'?`这 ${list.length} 条不算删除，同步到这台时会加回来。`:`这 ${list.length} 条算你删的，以后不再同步回来（备份库里还在）。`,'ok',6000);
  await refresh().catch(()=>{}); // 总览、Codex 页上的「等你确认」马上换掉
  return v;
}
/** 备份：把这台的 Codex 合进备份库（Codex 开着也可以）。quiet：同步前自动做的那次，不弹提示。 */
async function cxBackup(quiet=false){
  if(CX.busy||!cxOk())return false;
  CX.busy=true;CX.acc=0;CX.total=ST.codex.live.bytes||1;renderCodex();
  cxProg(true,'开始备份…',2);if(!quiet)SFX.blip();
  try{
    const r=await call('codexBackup');
    cxProg(false,`备份完成 · ${r.seconds.toFixed(1)} 秒`,100);CX.last=r;
    if(!quiet)toast('Codex 已备份',`备份库里共 ${r.visible} 条会话${r.added?` · 新加 ${r.added} 条`:''}${r.updated?` · 更新 ${r.updated} 条`:''}${r.displaced?` · ${r.displaced} 个旧文件存进了「旧版本」`:''}`,'ok',6000);
    CX.busy=false;await refresh();
    if(!quiet&&r.vanishedNew)await cxVanishAsk(r.vanished,r.vanishedAt,r.vanishedUpTo);
    return true;
  }catch(e){
    CX.busy=false;cxProg(false,'没有备份',0);renderCodex();
    toast('备份没有完成',e.message,'warn',8000);return false;
  }
}
/** 同步到这台：先把这台的备份一下，再把备份库合进这台。两边的会话都留下，同一条取较新的。 */
async function cxRestore(){
  if(CX.busy||!cxOk())return;
  CX.last=null;
  if(ST.codex.live.exists&&!(await cxBackup(true)))return;
  let plan;
  try{plan=await call('codexPlan');}catch(e){
    if(e.code==='NO_BACKUP'){toast('还没有备份','这台电脑上也没有 Codex 的数据','warn',6000);return;}
    await modal('现在不能同步','CHECK',`<p>${esc(e.message)}</p>`,[{label:'知道了',primary:true,value:'ok'}]);return;}
  // 这台一下少了很多条、还没确认：先问（数据没了就加回来）
  if((plan.vanished||[]).length&&(await cxVanishAsk(plan.vanished,plan.vanishedAt,plan.vanishedUpTo))){
    try{plan=await call('codexPlan');}catch(e){toast('现在不能同步',e.message,'warn',8000);return;}
  }
  const held=(plan.vanished||[]).length;
  const heldNote=held?`这台一下少了的 ${held} 条还在等你确认，这次先不加回来（备份库里都在，下次同步再问）。`:'';
  const add=plan.toAdd||[],upd=plan.toUpdate||[],arch=plan.archivedAdd||0;
  if(!add.length&&!upd.length&&!arch){
    const bk=CX.last;
    toast(held?'这次没有同步':'已经是最新的',`备份库里没有比这台更新的 Codex 会话，什么都没写。${bk&&(bk.added||bk.updated)?`这台的新内容（新加 ${bk.added||0} 条、更新 ${bk.updated||0} 条）刚才先存进了备份库，不会被旧的盖掉。`:held?'':'这台和备份库本来就一致。'}共 ${plan.mineCount} 条会话。${heldNote}`,held?'warn':'ok',held?10000:8000);return;}
  const li=(arr)=>`<ul class="newer">${arr.slice(0,20).map(t=>`<li>${esc(t.title||'未命名')} · ${fmtStamp(t.ms)}</li>`).join('')}${arr.length>20?`<li>…还有 ${arr.length-20} 条</li>`:''}</ul>`;
  const v=await modal('同步到这台电脑','SYNC',
    `<p>把备份库（${esc((plan.machines&&plan.machines.length?plan.machines:[plan.from.name]).join('、'))}）合进这台电脑的 Codex。<b>这台原有的会话都留着</b>，同一条会话取较新的那份。</p>
     <div class="big"><div><b>${add.length}</b>新加进来</div><div><b>${upd.length}</b>换成较新的</div><div><b>${plan.afterCount}</b>同步后共有</div></div>
     ${add.length?`<div class="note">新加进来的会话：${li(add)}</div>`:''}
     ${upd.length?`<div class="note">备份里更新的会话（这台的旧版本会存到一边，不删除）：${li(upd)}</div>`:''}
     ${arch?`<div class="note">另有 ${arch} 条归档了的会话这台没有，也一起放回来（在 Codex 的「已归档」里，不算在上面的数里）。</div>`:''}
     ${(plan.skippedDeleted||[]).length?`<div class="note">你删过、之后没在别处再聊过的 ${plan.skippedDeleted.length} 条不同步过来（备份库里还在，可以在备份档案里看）：${li(plan.skippedDeleted)}</div>`:''}
     ${held?`<div class="note">${heldNote}</div>`:''}
     ${cxOlderNote(plan)}
     <p>被换掉的本机文件存到一边，可以在安全中心撤销。登录信息、设置（config.toml）、插件和日志不动。</p>
     <p class="tip">写入时 ChatGPT App 要是关着的。还开着的话，点「同步」后会请你先把它关掉（只是关掉程序，不是退出登录）。</p>`,
    [{label:'取消',value:'no'},{label:'同步',primary:true,value:'yes'}]);
  if(v!=='yes')return;
  if(!(await waitCodexQuit('同步')))return;
  CX.busy=true;CX.n=0;CX.items=plan.items||1;renderCodex();cxProg(true,'合并中…',3);
  try{
    const r=await call('codexRestore');
    const ra=r.shownAdded??r.added,ru=r.shownUpdated??r.updated,rh=r.archivedAdded||0;
    cxProg(false,`同步完成 · 新加 ${ra} 条，更新 ${ru} 条`,100);
    CX.busy=false;await refresh();
    await modal('同步完成','DONE',`<p>现在可以打开 ChatGPT，在 Codex 里看到 <b>${r.afterCount??plan.afterCount}</b> 条会话：新加 <b>${ra}</b> 条，更新 <b>${ru}</b> 条${rh?`；另有 ${rh} 条归档了的会话放回了「已归档」里`:''}。</p>
      <p>第一次打开可能要重新登录。项目文件夹（代码）本身不在同步范围里；如果项目在这台电脑上的路径不同，需要在 Codex 里重新选一下项目文件夹。</p>
      ${r.moved?`<div class="note">被换掉的本机文件保存在：${esc(r.aside)}</div>`:''}`,[{label:'好',primary:true,value:'ok'}]);
  }catch(e){CX.busy=false;cxProg(false,'没有同步',0);renderCodex();toast('同步没有完成',e.message,'warn',9000);}
}
async function cxUndo(run){
  const e=ST.codex.history.find(x=>x.kind==='restore'&&x.run===run);if(!e)return;
  const v=await modal('撤销这次 Codex 同步','UNDO',`<p>撤销 <b>${esc(e.time.slice(0,16))}</b> 那次同步：</p>
    <ul><li>那次同步换上的文件（包括之后在上面新聊的内容）挪到一边保存，不删除；</li><li>同步前这台电脑原来的文件放回去。</li></ul>`,
    [{label:'取消',value:'no'},{label:'撤销',primary:true,value:'yes'}]);
  if(v!=='yes')return;
  if(!(await waitCodexQuit('撤销')))return;
  try{const r=await call('codexUndo',run);await refresh();renderRr();toast('已撤销',`现在的数据保存在 ${basename(r.away)}`,'ok',6500);}
  catch(err){toast('撤销没有完成',err.message,'warn',7000);}
}
const cxGo=()=>op('Codex 同步到这台',cxRestore);
$('#cxBackup').onclick=()=>op('Codex 备份',()=>cxBackup(false));
$('#cxRestore').onclick=cxGo;
VIEWS.codex={enter(){renderCodex();},primary(){cxGo();}};

/* ============================================================
   04 网页导出：ChatGPT、Claude 的分享链接 → 本地 Markdown
   ============================================================ */
const WE={list:[],dir:'',sel:null,busy:false};
function weDetect(v){
  try{const u=new URL(String(v||'').trim());if(u.protocol!=='https:'||!/^\/share\/[A-Za-z0-9-]{8,}\/?$/.test(u.pathname))return null;
    const h=u.hostname.toLowerCase();return h==='chatgpt.com'||h==='chat.openai.com'?'chatgpt':h==='claude.ai'?'claude':null;}catch{return null;}
}
const weTag=site=>site==='chatgpt'?'<span class="tag-gpt">CHATGPT</span>':'<span class="tag-cl">CLAUDE</span>';
function weSt(text,cls){const el=$('#weSt');el.className='we-st'+(cls?' '+cls:'');el.textContent=text;}
function weInput(){
  const site=weDetect($('#weUrl').value);
  $('#weGpt').classList.toggle('on',site==='chatgpt');$('#weCl').classList.toggle('on',site==='claude');
  $('#weGo').disabled=!site||WE.busy;
  if(!WE.busy){const v=$('#weUrl').value.trim();
    if(!v)weSt('在 ChatGPT 或 Claude 网页上点「分享」→「复制链接」，粘贴到这里。只能导出公开的分享链接。');
    else if(!site)weSt('这不是 ChatGPT 或 Claude 的分享链接。链接应该像 https://chatgpt.com/share/… 或 https://claude.ai/share/…','err');
    else weSt(`识别为 ${site==='chatgpt'?'ChatGPT':'Claude'} 分享链接，按回车或点「导出」。`,'ok');}
}
async function weLoad(){
  try{const r=await call('webExports');WE.list=r.list;WE.dir=r.dir;}catch(e){WE.list=[];}
  renderWe();
}
function renderWe(){
  const L=WE.list;
  $('#weCount').innerHTML=`<b>${L.length}</b> 个`;
  $('#weBody').innerHTML=L.map((r,n)=>`<div class="trow we${r.missing?' missing':''}${WE.sel===r.md?' sel':''}" data-k="${n}" style="animation-delay:${Math.min(n,20)*30}ms">
    <div class="tt"><span title="${esc(r.title)}">${esc(r.title)}</span></div><span>${weTag(r.site)}</span>
    <span class="mono">${r.messages}<i class="we-ft">${esc(WE_EXT[r.format||'md'])}</i></span><span class="mono">${fmtStamp(r.exportedAt)}</span>
    <span class="acts">${r.missing?'<span class="dimb">文件已被挪走</span>':`<button class="btn sm" data-open="${n}">打开</button><button class="btn sm" data-show="${n}">${IS_MAC?'访达':'文件夹'}</button>`}</span></div>`).join('')
    ||'<div class="empty">还没有导出过。粘贴一条分享链接试试。</div>';
  $$('#weBody .trow').forEach(el=>el.onclick=ev=>{if(ev.target.closest('button'))return;weShow(+el.dataset.k);});
  $$('#weBody [data-open]').forEach(b=>b.onclick=()=>call('openExport',WE.list[+b.dataset.open].md).catch(e=>toast('打不开',e.message,'warn',5000)));
  $$('#weBody [data-show]').forEach(b=>b.onclick=()=>call('reveal',WE.list[+b.dataset.show].md).catch(()=>{}));
  if(WE.sel==null&&L.length)weShow(0);
}
function weShow(k){
  const r=WE.list[k];if(!r)return;WE.sel=r.md;SFX.blip();
  $$('#weBody .trow').forEach(x=>x.classList.toggle('sel',+x.dataset.k===k));
  const name=r.site==='chatgpt'?'ChatGPT':'Claude';
  $('#wePv').innerHTML=`<h3>${esc(r.title)}</h3><div class="meta">${weTag(r.site)} &nbsp;${r.messages} 条消息 · ${r.rounds} 轮${r.created?' · 创建于 '+fmtStamp(r.created):''}<br>导出于 ${fmtStamp(r.exportedAt)} · ${bytes(r.bytes).s}</div>
    <div class="chat">${(r.preview||[]).map((m,i)=>`<div class="bub ${m.role==='user'?'u':'a'}" style="animation-delay:${i*90}ms">${esc(m.text)}${m.text.length>=280?'…':''}</div>`).join('')}</div>`;
}
async function weGo(){
  const link=$('#weUrl').value.trim(),site=weDetect(link);
  if(!site||WE.busy)return;
  WE.busy=true;$('#weGo').disabled=true;$('.we-bar').classList.add('run');SFX.blip();
  weSt('打开分享页…');
  try{
    const r=await call('webExport',link,WE.fmt);
    $('#weUrl').value='';
    if(r.skipped){weSt(`「${r.title}」和上次导出的内容一样，没有重复保存。`,'ok');toast('内容没有变化',`「${r.title}」上次已经导出过，没有重复保存`,'info',5000);}
    else{weSt(`已导出「${r.title}」：${r.messages} 条消息。`,'ok');toast('导出完成',`「${r.title}」· ${r.messages} 条消息${r.again?' · 内容有更新，另存了一份新的':''}`,'ok',5500);}
    WE.sel=r.md;await weLoad();const k=WE.list.findIndex(x=>x.md===r.md);if(k>=0)weShow(k);
  }catch(e){weSt(e.message,'err');toast('没有导出',e.message,'warn',8000);}
  finally{WE.busy=false;$('.we-bar').classList.remove('run');weInput();}
}
if(ARK)ARK.onProgress(p=>{if(p.op==='webExport'&&p.text)weSt(p.text);});
$('#weUrl').oninput=weInput;
$('#weUrl').onkeydown=e=>{e.stopPropagation();if(e.key==='Enter')weGo();};
$('#weGo').onclick=weGo;
$('#weOpenDir').onclick=async()=>{if(!WE.dir){await weLoad();}call('reveal',WE.list[0]?WE.list[0].md:WE.dir).catch(()=>{});};
const WE_EXT={md:'MD',html:'HTML',txt:'TXT'};
function weFmt(f){WE.fmt=WE_EXT[f]?f:'md';$$('#weFmt button').forEach(b=>b.classList.toggle('on',b.dataset.f===WE.fmt));}
$$('#weFmt button').forEach(b=>b.onclick=()=>{weFmt(b.dataset.f);SFX.tick();});
VIEWS.web={enter(){if(!WE.fmt)weFmt(ST&&ST.prefs&&ST.prefs.webFormat||'md');weInput();weLoad();setTimeout(()=>$('#weUrl').focus(),300);}};

/* ============================================================
   06 备份档案
   ============================================================ */
const AR={f:'all',q:'',sel:null};
function accBadges(keys){return '<span class="acc">'+keys.map(k=>{const a=accOf(k);return a?`<i style="color:${a.color}" title="${esc(a.label)}">${a.k}</i>`:'';}).join('')+'</span>';}
function renderChips(){
  const inVault=ACC.filter(a=>a.backupN);
  const chips=[['all','全部'],...inVault.map(a=>[a.key,a.name+(a.current?'（当前）':'')]),...(cxRows().length?[['codex','Codex']]:[]),['star','已置顶'],['arch','已归档'],['notx','无正文']];
  if(!chips.some(c=>c[0]===AR.f))AR.f='all';
  $('#arChips').innerHTML=chips.map(([f,l])=>`<button data-f="${esc(f)}" class="${AR.f===f?'on':''}">${esc(l)}</button>`).join('');
  $$('#arChips button').forEach(b=>b.onclick=()=>{AR.f=b.dataset.f;SFX.tick();renderChips();renderAr();});
}
/** 备份里的 Codex 会话，整理成和 Claude 会话一样的字段。 */
function cxRows(){
  if(!cxOk())return [];
  return ST.codex.threads.map(t=>({codex:t,sessionId:'codex:'+t.id,title:t.title,cwd:t.cwd,accounts:[],model:t.model,lastActivityMs:t.ms,createdMs:t.created,
    hasTranscript:true,transcriptBytes:0,starred:t.pinned,archived:t.archived}));
}
function renderAr(){
  if(!ST)return;
  const CR=cxRows(),q=AR.q.trim().toLowerCase();
  const S=CR.length?[...ST.status.sessions,...CR].sort((a,b)=>b.lastActivityMs-a.lastActivityMs):ST.status.sessions;
  $('#arSub').textContent=CR.length?`Claude ${ST.status.sessions.length} 条 · Codex ${CR.length} 条 · 每一条都能找回`:`${S.length} 条会话 · 每一条都能找回`;
  const rows=S.filter(s=>(AR.f==='all'||(AR.f==='codex'?!!s.codex:AR.f==='star'?s.starred:AR.f==='arch'?s.archived:AR.f==='notx'?!s.hasTranscript:s.accounts.includes(AR.f)))
    &&(!q||(s.title+' '+s.cwd).toLowerCase().includes(q)));
  $('#arBody').innerHTML=rows.slice(0,500).map((s,n)=>`<div class="trow${AR.sel===s.sessionId?' sel':''}" data-id="${esc(s.sessionId)}" style="animation-delay:${Math.min(n,20)*30}ms">
    <div class="tt">${s.starred?'<span class="star">★</span>':''}<span title="${esc(s.title)}">${esc(s.title||'未命名')}</span></div><span class="mono" title="${esc(s.cwd)}">${esc(basename(s.cwd)||'—')}</span><span>${s.codex?'<span class="tag-cx">CODEX</span>':accBadges(s.accounts)}</span>
    <span class="mono">${s.transcriptBytes?bytes(s.transcriptBytes).s:s.codex?'有':'—'}</span><span class="mono">${ago(Date.now()-s.lastActivityMs)}</span><span class="mono">${esc((s.model||'').replace(/^claude-/,'')||'—')}</span>
    ${!s.hasTranscript?'<span class="warnb">无正文</span>':s.archived?'<span class="dimb">已备份 · 已归档</span>':'<span class="okb">已备份</span>'}</div>`).join('')
    ||`<div class="empty">${S.length?'没有匹配的会话':'备份里还没有会话。<br>点总览页的「全部备份」，或者 Claude 页的「只备份」开始第一次备份。'}</div>`;
  $$('#arBody .trow').forEach(r=>r.onclick=()=>openDr(r.dataset.id));
}
async function openDr(id){
  if(id.startsWith('codex:'))return openCxDr(id);
  const s=ST.status.sessions.find(x=>x.sessionId===id);if(!s)return;
  AR.sel=id;SFX.blip();
  $$('#arBody .trow').forEach(x=>x.classList.toggle('sel',x.dataset.id===id));
  const reveal=IS_MAC?'在访达中显示':'在文件夹中显示';
  $('#drB').innerHTML=`<h3>${s.starred?'<span style="color:var(--amber)">★</span> ':''}${esc(s.title||'未命名')}</h3>
    <div class="kv"><span>会话 ID</span><b>${esc(s.cliSessionId||'—')}</b><span>项目文件夹</span><b class="wrap">${esc(s.cwd||'—')}</b>
    <span>所在账号</span><b>${accBadges(s.accounts)} ${s.accounts.length>1?'&nbsp;多个账号都有 · 恢复时取最新版':''}</b>
    <span>聊天正文</span><b id="drTx">${s.hasTranscript?bytes(s.transcriptBytes).s+' · 读取中…':'没有（备份前已被清理）'}</b>
    <span>创建</span><b>${fmtStamp(s.createdMs)}</b><span>最后活动</span><b>${fmtStamp(s.lastActivityMs)}</b><span>模型</span><b>${esc(s.model||'—')}</b></div>
    <div class="chat" id="drChat"></div>
    <div class="dr-act"><button class="btn sm primary" id="drExp" ${s.hasTranscript?'':'disabled'}>导出为 Markdown</button><button class="btn sm" id="drShow" ${s.hasTranscript?'':'disabled'}>${reveal}</button></div>`;
  $('#arWrap').classList.add('open');
  let file=null;
  if(s.hasTranscript){
    try{const p=await call('preview',s.cliSessionId);if(AR.sel!==id)return;file=p.file;
      $('#drTx').textContent=`${bytes(s.transcriptBytes).s} · ${p.turns} 轮对话`;
      $('#drChat').innerHTML=p.messages.map((m,k)=>`<div class="bub ${m.role==='user'?'u':'a'}" style="animation-delay:${k*120}ms">${esc(m.text)}</div>`).join('')||'<div class="empty">正文里没有文字内容</div>';
    }catch(e){$('#drChat').innerHTML=`<div class="empty">${esc(e.message)}</div>`;}
  }else $('#drChat').innerHTML='<div class="empty">这条会话的聊天正文在备份之前就被 Claude 自动清理了。</div>';
  $('#drExp').onclick=async()=>{try{const p=await call('exportMarkdown',s.cliSessionId,s.title);if(p)toast('导出完成',basename(p),'ok',3200);}catch(e){toast('导出失败',e.message,'warn',5000);}};
  $('#drShow').onclick=()=>{if(file)call('reveal',file).catch(()=>{});};
}
function openCxDr(id){
  const s=cxRows().find(x=>x.sessionId===id);if(!s)return;const t=s.codex;
  AR.sel=id;SFX.blip();
  $$('#arBody .trow').forEach(x=>x.classList.toggle('sel',x.dataset.id===id));
  $('#drB').innerHTML=`<h3>${t.pinned?'<span style="color:var(--amber)">★</span> ':''}${esc(t.title||'未命名')}</h3>
    <div class="kv"><span>会话 ID</span><b>${esc(t.id)}</b><span>项目文件夹</span><b class="wrap">${esc(t.cwd||'—')}</b>
    <span>来源</span><b><span class="tag-cx">CODEX</span>${esc(ST.codex.backup.machine.name)} 的备份</b>
    <span>创建</span><b>${fmtStamp(t.created)}</b><span>最后活动</span><b>${fmtStamp(t.ms)}</b><span>模型</span><b>${esc(t.model||'—')}</b>
    <span>用量</span><b>${t.tokens?t.tokens.toLocaleString('en-US')+' tokens':'—'}</b></div>
    <div class="chat"><div class="empty">Codex 的会话按整条会话备份和同步。<br>同步到电脑上以后，在 ChatGPT 的 Codex 里打开就能看到完整内容。</div></div>
    <div class="dr-act"><button class="btn sm" id="drShow">${IS_MAC?'在访达中显示备份':'在文件夹中显示备份'}</button></div>`;
  $('#arWrap').classList.add('open');
  $('#drShow').onclick=()=>call('reveal',ST.codex.vault+'/codex').catch(()=>{});
}
$('#drClose').onclick=()=>{AR.sel=null;$('#arWrap').classList.remove('open');$$('#arBody .trow').forEach(x=>x.classList.remove('sel'));};
$('#arQ').oninput=e=>{AR.q=e.target.value;renderAr();};
$('#arQ').onkeydown=e=>e.stopPropagation();
VIEWS.archive={enter(){renderChips();renderAr();}};

/* ============================================================
   05 备份记录
   ============================================================ */
function dayKey(ms){const d=new Date(ms);return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;}
function renderChart(){
  const H_=allHistory(),today=new Date();today.setHours(0,0,0,0);
  const DAYS=[];for(let i=29;i>=0;i--){const ms=today.getTime()-i*864e5;DAYS.push({i,ms,v:0,n:0,files:0});}
  const idx=new Map(DAYS.map((d,k)=>[dayKey(d.ms),k]));
  for(const e of H_)if(e.kind==='backup'){const k=idx.get(dayKey(parseTime(e.time)));if(k!==undefined){DAYS[k].v+=parseSize(e.size);DAYS[k].n++;DAYS[k].files+=e.files;}}
  const svg=$('#chartSvg'),bb=svg.getBoundingClientRect(),W=bb.width/SCALE||1000,H=bb.height/SCALE||220,n=DAYS.length,bw=W/n;
  const mxv=Math.max(.1,...DAYS.map(d=>d.v)),p10=Math.pow(10,Math.floor(Math.log10(mxv))),max=[1,2,4,5,10].map(k=>k*p10).find(k=>k>=mxv);
  svg.setAttribute('viewBox',`0 0 ${W.toFixed(0)} ${H.toFixed(0)}`);
  let s=`<defs><linearGradient id="gBar" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3ce8ff"/><stop offset="1" stop-color="#3d7dff" stop-opacity=".15"/></linearGradient>
    <linearGradient id="gBarH" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#3ce8ff" stop-opacity=".3"/></linearGradient></defs>`;
  for(const g of [0,.25,.5,.75,1]){const y=H-22-(H-34)*g;const lv=max*g;s+=`<line x1="0" x2="${W}" y1="${y}" y2="${y}" stroke="rgba(${PAL.lnr},.08)"/><text x="${W}" y="${y-4}" text-anchor="end" fill="#3c5368" style="font:10px var(--mono)">${g===0?'0':+lv.toPrecision(3)}</text>`;}
  DAYS.forEach((d,k)=>{const h=(H-34)*Math.min(1,d.v/max)+(d.n&&d.v<max*.01?2:0),x=k*bw+bw*.22,y=H-22-h;const dt=new Date(d.ms);
    s+=`<g class="bar-g" data-k="${k}"><rect x="${k*bw}" y="0" width="${bw}" height="${H}" fill="transparent"/><rect class="bar-r" x="${x}" width="${bw*.56}" y="${H-22}" height="0" data-h="${h}" rx="1.5" fill="url(#gBar)" style="filter:drop-shadow(0 0 4px rgba(${PAL.cyr},.5))"/></g>`;
    if(k%5===0||k===n-1)s+=`<text x="${k*bw+bw/2}" y="${H-4}" text-anchor="middle" fill="#7d98ad" style="font:10px var(--mono)">${k===n-1?'今天':pad(dt.getMonth()+1)+'/'+pad(dt.getDate())}</text>`;});
  svg.innerHTML=s;
  const bars=$$('#chartSvg .bar-r'),t0=performance.now(),base=H-22;
  (function grow(nw){let busy=false;bars.forEach((r,k)=>{const k2=clamp((nw-t0-k*22)/900);if(k2<1)busy=true;const e=easeOut(k2),h=+r.dataset.h*e;
    r.setAttribute('height',h.toFixed(1));r.setAttribute('y',(base-h).toFixed(1));});if(busy)requestAnimationFrame(grow);})(t0);
  const tip=$('#tip');
  $$('#chartSvg .bar-g').forEach(g=>{g.onmouseenter=()=>{const d=DAYS[+g.dataset.k],dt=new Date(d.ms);
      tip.innerHTML=`${dt.getMonth()+1} 月 ${dt.getDate()} 日 · <b>${d.v.toFixed(1)} MB</b><br>${d.n?d.n+' 次备份 · '+d.files+' 个文件新增/更新':'当天没有备份'}`;tip.style.opacity=1;};
    g.onmousemove=e=>{const b=$('#chart').getBoundingClientRect();tip.style.left=((e.clientX-b.left)/SCALE+14)+'px';tip.style.top=((e.clientY-b.top)/SCALE-10)+'px';};
    g.onmouseleave=()=>tip.style.opacity=0;});
  const recent=H_.filter(e=>e.kind==='backup'&&Date.now()-parseTime(e.time)<30*864e5);
  $('#tlPill').innerHTML=`近 30 天 <b>${recent.length} 次备份</b> · 备份库 <b>${bytes(vaultBytes()).s}</b>`;
}
function renderTl(){
  const H_=allHistory();
  const firstOf=cx=>{for(let i=H_.length-1;i>=0;i--)if(H_[i].kind==='backup'&&(H_[i].app==='codex')===cx)return H_[i];return null;};
  const F1=firstOf(false),F2=firstOf(true);
  $('#tlB').innerHTML=H_.slice(0,60).map((e,k)=>{
    const first=e===F1||e===F2;
    if(e.app==='codex'){
      if(e.kind==='backup')return `<div class="tl-i" style="--c:${first?PAL.am:PAL.vi};animation-delay:${Math.min(k,16)*50}ms"><div class="h"><em>${first?'Codex 首次备份':'Codex 备份'}</em><b style="font-weight:500">${esc(e.machine)} · ${e.sessions} 条会话</b><time>${esc(e.time.slice(5,16))}</time></div><p>更新 ${e.files} 个文件 · ${esc(e.size)}</p></div>`;
      return `<div class="tl-i${e.undone?' undone':''}" style="--c:#a46bff;animation-delay:${Math.min(k,16)*50}ms"><div class="h"><em>${e.undone?'已撤销':'Codex 同步'}</em><b style="font-weight:500">同步到 ${esc(e.machine)}</b><time>${esc(e.time.slice(5,16))}</time></div><p>换上 ${e.placed} 项 · 原来的 ${e.moved} 项已存到一边</p></div>`;
    }
    if(e.kind==='backup')return `<div class="tl-i" style="--c:${first?PAL.am:PAL.cy};animation-delay:${Math.min(k,16)*50}ms"><div class="h"><em>${first?'首次备份':'备份'}</em><b style="font-weight:500">共 ${e.sessions} 条会话</b><time>${esc(e.time.slice(5,16))}</time></div><p>新增/更新 ${e.files} 个文件 · ${esc(e.size)}</p></div>`;
    return `<div class="tl-i${e.undone?' undone':''}" style="--c:#35ffb4;animation-delay:${Math.min(k,16)*50}ms"><div class="h"><em>${e.undone?'已撤销':'恢复'}</em><b style="font-weight:500">${esc(accLabel(e.target))}</b><time>${esc(e.time.slice(5,16))}</time></div><p>新建 ${e.added} 个文件 · 替换 ${e.replaced} 个${e.replaced?' · 原文件已存档':''}</p></div>`;
  }).join('')||'<div class="empty" style="grid-column:1/-1">还没有备份记录。</div>';
}
VIEWS.timeline={enter(){if(!ST)return;renderChart();renderTl();}};

/* ============================================================
   06 安全中心：恢复记录 + 撤销
   ============================================================ */
function renderRr(){
  const L_=allHistory().filter(e=>e.kind==='restore');
  // Codex 只能撤销最近一次同步（撤销更早的会把之后的进度挪到没人记得的地方）
  const cxLatest=L_.filter(e=>e.app==='codex'&&!e.undone).map(e=>String(e.run)).sort().pop();
  $('#rrB').innerHTML=L_.map(e=>e.app==='codex'
    ?`<div class="rr-i"><div><span class="tag-cx">CODEX</span>${e.undone?'（已撤销）':''}同步到 ${esc(e.machine)}<small>${esc(e.time.slice(0,16))} · 换上 ${e.placed} 项 · 原来的 ${e.moved} 项已保存${!e.undone&&String(e.run)!==cxLatest?' · 要先撤销后面那次':''}</small></div><span class="n">原数据已保存</span><button class="btn sm" data-cx="${esc(e.run)}" ${e.undone||String(e.run)!==cxLatest?'disabled':''}>↶ 撤销</button></div>`
    :`<div class="rr-i"><div>${e.undone?'（已撤销）':''}${e.partial?'（没做完）':''}恢复到 ${esc(accLabel(e.target))}<small>${esc(e.time.slice(0,16))} · 新建 ${e.added} 个文件 · 替换 ${e.replaced} 个</small></div><span class="n">清单已保存</span><button class="btn sm" data-r="${esc(e.record)}" ${e.undone?'disabled':''}>↶ 撤销</button></div>`).join('')
    ||'<div class="empty">还没有恢复过。每次同步写入当前账号后，这里会留一条记录，可以一键撤销。</div>';
  $$('#rrB .btn[data-r]').forEach(b=>b.onclick=()=>undo(b.dataset.r));
  $$('#rrB .btn[data-cx]').forEach(b=>b.onclick=()=>cxUndo(b.dataset.cx));
}
async function undo(record){
  const e=ST.status.history.find(x=>x.record===record);if(!e)return;
  const v=await modal('撤销这次恢复','UNDO',`<p>撤销 <b>${esc(e.time.slice(0,16))}</b> 那次恢复：</p>
    <ul><li>这次<b>新建</b>的 ${e.added} 个文件，挪进恢复记录里的「撤销移出」文件夹（不删除）；</li><li>这次<b>替换</b>的 ${e.replaced} 个文件，放回替换前的原版本。</li></ul>
    <div class="note">恢复之后又被改动过的文件（比如在 Claude 里接着聊过的会话）会保留现状，不会被撤销。</div>`,
    [{label:'取消',value:'no'},{label:'撤销',primary:true,value:'yes'}]);
  if(v!=='yes')return;
  if(!(await waitClaudeQuit('撤销')))return;
  try{const r=await call('undo',record);await refresh();renderRr();
    toast('已撤销',`移出 ${r.moved} 个文件，放回 ${r.restored} 个原文件${r.kept.length?`，${r.kept.length} 个之后改动过的文件保留现状`:''}`,'ok',6500);}
  catch(err){toast('撤销没有完成',err.message,'warn',7000);}
}
VIEWS.security={enter(){if(ST)renderRr();}};

/* ============================================================
   07 设置
   ============================================================ */
$('#dataDirPick').onclick=async()=>{
  try{const d=await call('chooseDataDir');if(!d)return;await refresh();go(CUR);toast('备份库位置已更改',d,'ok',4200);}catch(e){toast('没有更改',e.message,'warn',5000);}
};
$('#dataDirOpen').onclick=()=>{if(ST)call('reveal',ST.prefs.dataDir).catch(()=>{});};
VIEWS.settings={enter(){}};

/* ============================================================
   10 数字资产顾问：只读备份库，给项目和成长上的建议
   ============================================================ */
const AD={st:null,cat:null,cur:null,running:false,pending:false,raf:0,open:new Set(),hint:''};
const AD_ICON={list_projects:'▦',list_sessions:'☰',read_session:'▤',search:'⌕',read_notes:'✎'};
const fmtTok=n=>{n=n||0;return n>=1e6?(n/1e6).toFixed(2)+'M':n>=1e4?(n/1e3).toFixed(1)+'K':String(n);};

/** 安全的 Markdown：先整体转义；链接只显示文字，图片只显示说明，不加载任何外部内容。 */
function mdSafe(src){
  const lines=String(src||'').replace(/\r\n?/g,'\n').split('\n');
  const out=[];let i=0;
  const inline=s=>{
    let t=esc(s);const codes=[];
    t=t.replace(/`([^`]+)`/g,(m,c)=>{codes.push(c);return '\u0000'+(codes.length-1)+'\u0000';});
    t=t.replace(/!\[([^\]]*)\]\([^)]*\)/g,(m,a)=>`<span class="ad-img">［图片${a?'：'+a:''}］</span>`);
    t=t.replace(/\[([^\]]+)\]\(([^)\s]*)[^)]*\)/g,(m,a,u)=>`<span class="ad-link" title="${u}">${a}</span>`);
    t=t.replace(/\*\*(.+?)\*\*/g,'<b>$1</b>').replace(/__(.+?)__/g,'<b>$1</b>');
    t=t.replace(/(^|[^*\w])\*(?!\s)([^*]+?)\*(?!\*)/g,'$1<i>$2</i>');
    t=t.replace(/~~(.+?)~~/g,'<s>$1</s>');
    return t.replace(/\u0000(\d+)\u0000/g,(m,k)=>`<code>${codes[+k]}</code>`);
  };
  const LIST=/^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const isTable=k=>/^\s*\|.*\|\s*$/.test(lines[k]||'');
  const isSep=k=>/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[k]||'');
  while(i<lines.length){
    const l=lines[i];let m;
    if(/^\s*```/.test(l)){const buf=[];i++;while(i<lines.length&&!/^\s*```/.test(lines[i])){buf.push(lines[i]);i++;}i++;out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);continue;}
    if(/^\s*$/.test(l)){i++;continue;}
    if((m=/^\s*(#{1,6})\s+(.*?)\s*#*\s*$/.exec(l))){const h=m[1].length<=2?'h3':'h4';out.push(`<${h}>${inline(m[2])}</${h}>`);i++;continue;}
    if(/^\s*([-*_])(\s*\1){2,}\s*$/.test(l)){out.push('<hr>');i++;continue;}
    if(isTable(i)&&isSep(i+1)){
      const cells=r=>r.trim().replace(/^\|/,'').replace(/\|$/,'').split('|').map(c=>c.trim());
      const head=cells(l);i+=2;const rows=[];
      while(i<lines.length&&isTable(i)){rows.push(cells(lines[i]));i++;}
      out.push(`<div class="ad-tbl"><table><thead><tr>${head.map(c=>`<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map(r=>`<tr>${head.map((_,k)=>`<td>${inline(r[k]||'')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if(/^\s*>/.test(l)){const buf=[];while(i<lines.length&&/^\s*>/.test(lines[i])){buf.push(lines[i].replace(/^\s*>\s?/,''));i++;}out.push(`<blockquote>${buf.map(inline).join('<br>')}</blockquote>`);continue;}
    if(LIST.test(l)){
      const items=[];
      while(i<lines.length){
        const s=lines[i],mm=LIST.exec(s);
        if(mm){const ind=mm[1].replace(/\t/g,'    ').length;items.push({d:ind>=6?2:ind>=2?1:0,o:/\d/.test(mm[2]),n:parseInt(mm[2],10)||1,t:mm[3]});i++;}
        else if(items.length&&/^\s{2,}\S/.test(s)){items[items.length-1].t+=' '+s.trim();i++;}
        else if(/^\s*$/.test(s)&&LIST.test(lines[i+1]||'')){i++;}
        else break;
      }
      let html='';const stack=[];
      for(const it of items){
        while(stack.length&&stack[stack.length-1].d>it.d)html+=`</li></${stack.pop().tag}>`;
        const top=stack[stack.length-1];
        if(!top||top.d<it.d){const tag=it.o?'ol':'ul';stack.push({d:it.d,tag});html+=`<${tag}${it.o&&it.n>1?` start="${it.n}"`:''}><li>`;}
        else html+='</li><li>';
        html+=inline(it.t);
      }
      while(stack.length)html+=`</li></${stack.pop().tag}>`;
      out.push(html);continue;
    }
    const buf=[l];i++;
    while(i<lines.length&&!/^\s*$/.test(lines[i])&&!/^\s*(#{1,6}\s|```|>)/.test(lines[i])&&!LIST.test(lines[i])&&!(isTable(i)&&isSep(i+1)))
      {buf.push(lines[i]);i++;}
    out.push(`<p>${buf.map(inline).join('<br>')}</p>`);
  }
  return out.join('');
}

function adAppend(reply,kind,text){const last=reply.parts[reply.parts.length-1];if(last&&last.type===kind)last.text+=text;else reply.parts.push({type:kind,text});}
function adProviderName(){
  const s=AD.st;if(!s)return '';
  if(s.provider==='anthropic')return 'Claude';
  const p=s.presets.find(x=>x.id===s.openai.preset);return p?p.name.replace(/（.*）/,''):'OpenAI 兼容';
}
function adModelName(){const s=AD.st;return s?(s.provider==='anthropic'?s.anthropic.model:s.openai.model):'';}
function adReady(){
  const s=AD.st;if(!s)return false;
  if(s.provider==='anthropic')return !!(s.anthropic.key&&s.anthropic.model);
  const p=s.presets.find(x=>x.id===s.openai.preset)||{};
  return !!(s.openai.base&&s.openai.model&&(s.openai.key||p.noKey||/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(s.openai.base)));
}

async function adEnter(){
  try{AD.st=await call('advisorState');}catch(e){toast('顾问没能打开',e.message,'warn',7000);return;}
  adChrome();adHist();
  if(!AD.cur)adRender();
  if(!AD.st.consent){setTimeout(adConsent,350);}
  call('advisorProjects').then(c=>{AD.cat=c;adScope();if(!AD.cur)adRender();}).catch(()=>{AD.cat=null;adScope();});
  setTimeout(()=>{if(CUR==='advisor'&&!MODAL)$('#adText').focus();},400);
}
function adChrome(){
  const s=AD.st,ready=adReady();
  $('#adModel').innerHTML=ready?`<i class="dot"></i>${esc(adProviderName())} <b>${esc(adModelName())}</b>${s.provider==='anthropic'?` · ${s.anthropic.depth==='standard'?'标准':'深入'}`:''}`
    :'<i class="dot amber"></i>模型 <b>未设置</b>';
  adButtons();
}
function adButtons(){
  $('#adSend').style.display=AD.running?'none':'';
  $('#adStop').style.display=AD.running?'':'none';
  $('#adNew').disabled=AD.running;
  $$('.ad-card').forEach(b=>b.disabled=AD.running);
  const bd=$('#adBadge');bd.style.display=AD.running?'':'none';
}
function adScope(){
  const s=AD.st&&AD.st.scope,c=AD.cat&&AD.cat.counts;
  if(!s){$('#adScope').innerHTML='<div class="empty">读取中…</div>';return;}
  const row=(on,label,n,u)=>`<div class="row${on?'':' off'}"><i>${on?'✓':'—'}</i><span>${label}</span><b>${c?(n||0)+' '+u:'—'}</b></div>`;
  const more=[];
  if(s.excludeProjects.length)more.push(`排除了 ${s.excludeProjects.length} 个项目`);
  if(c&&c.deleted&&!s.includeDeleted)more.push(`不看 ${c.deleted} 条你在 App 里删掉的会话`);
  if(c&&c.deleted&&s.includeDeleted)more.push(`也看你在 App 里删掉的 ${c.deleted} 条会话`);
  $('#adScope').innerHTML=row(s.claude,'Claude Code',c&&c.claude,'条')+row(s.codex,'Codex',c&&c.codex,'条')+row(s.web,'网页对话',c&&c.web,'条')+row(s.notes,'规则和记忆笔记',c&&c.notes,'份')
    +(more.length?`<div class="more">${esc(more.join('；'))}</div>`:'');
}
function adHist(){
  const L=(AD.st&&AD.st.chats)||[];
  const run=new Set((AD.st&&AD.st.running)||[]);
  $('#adHist').innerHTML=L.map((c,n)=>`<div class="ad-h${AD.cur&&AD.cur.id===c.id?' on':''}" data-id="${esc(c.id)}" style="animation-delay:${Math.min(n,15)*25}ms">
    <b title="${esc(c.title)}">${esc(c.title)}</b><small>${fmtStamp(c.updated)} · ${c.turns} 问${c.model?' · '+esc(c.model):''}${run.has(c.id)?'<em class="live">回答中</em>':''}</small></div>`).join('')
    ||'<div class="empty">还没有对话。<br>右边点一张卡片，或者直接问它。</div>';
  $$('#adHist .ad-h').forEach(el=>el.onclick=()=>adOpen(el.dataset.id));
}
async function adOpen(id){
  if(AD.running&&AD.cur&&AD.cur.id!==id){toast('顾问正在回答','等它说完或者点「停止」，再切换对话。','info',4000);return;}
  try{AD.cur=await call('advisorOpen',id);}catch(e){toast('打不开这个对话',e.message,'warn',6000);return;}
  AD.open.clear();SFX.blip();adHist();adRender(true);
}
function adNew(){if(AD.running)return;AD.cur=null;AD.open.clear();SFX.blip();adHist();adRender();$('#adText').focus();}

function adReplyHtml(r,idx){
  const parts=r.parts||[];let html='';let k=0;
  while(k<parts.length){
    const p=parts[k];
    if(p.type==='tool'){
      const g=[];while(k<parts.length&&parts[k].type==='tool'){g.push(parts[k]);k++;}
      html+=`<div class="ad-steps">${g.map(x=>`<div class="ad-step${x.running?' run':x.ok?' ok':' bad'}"><i>${AD_ICON[x.name]||'•'}</i><span title="${esc(x.label)}">${esc(x.label)}</span>${x.error?`<em title="${esc(x.error)}">${esc(x.error)}</em>`:''}<b>${x.running?'':x.ok?'✓':'✕'}</b></div>`).join('')}</div>`;
      continue;
    }
    if(p.type==='thinking'){
      const key=idx+':'+k,live=!r.done&&k===parts.length-1;
      const tail=p.text.replace(/\s+/g,' ').trim().slice(-60);
      html+=`<details class="ad-think" data-k="${key}"${AD.open.has(key)?' open':''}><summary>${live?'正在思考':'思考过程'}<em>${esc(tail)}</em></summary><div>${esc(p.text)}</div></details>`;
    }else if(p.type==='text')html+=`<div class="ad-md">${mdSafe(p.text)}</div>`;
    else if(p.type==='notice')html+=`<div class="ad-note${p.error?' err':''}">${esc(p.text)}</div>`;
    k++;
  }
  const last=parts[parts.length-1];
  if(!r.done&&(!last||last.type!=='text'||!last.text))html+='<div class="ad-typing"><i></i><i></i><i></i></div>';
  const u=r.usage||{};
  const foot=r.done&&(u.input||u.output)?`<div class="ad-foot">${esc(r.model||'')} · 输入 ${fmtTok(u.input)}${u.cached?`（其中缓存 ${fmtTok(u.cached)}）`:''} · 输出 ${fmtTok(u.output)} token</div>`:'';
  const hasText=parts.some(x=>x.type==='text'&&x.text);
  return `<div class="who"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M10 3.5l1.8 4.9 4.9 1.8-4.9 1.8L10 16.9l-1.8-4.9-4.9-1.8 4.9-1.8z"/></svg>ADVISOR${r.done&&hasText?`<button class="cp" data-cp="${idx}">复制</button>`:''}</div>${html}${foot}`;
}
function adHello(){
  const c=AD.cat&&AD.cat.counts,s=AD.st&&AD.st.scope;
  const n=c&&s?(s.claude&&c.claude||0)+(s.codex&&c.codex||0)+(s.web&&c.web||0):0;
  const parts=c&&s?[s.claude&&c.claude?`Claude Code ${c.claude}`:'',s.codex&&c.codex?`Codex ${c.codex}`:'',s.web&&c.web?`网页对话 ${c.web}`:''].filter(Boolean).join(' · '):'';
  const intro=c?(n?`我会读你备份库里的 <b>${n}</b> 条会话（${esc(parts)}）${s.notes&&c.notes?`和 <b>${c.notes}</b> 份规则、记忆笔记`:''}，从里面找出你的项目进展、成长轨迹和工作习惯，给你具体的建议。只读，不改任何备份。`
    :'备份库里还没有能看的会话。先在总览页点「全部备份」，再来找我。')
    :'正在读取备份库…';
  const warn=AD.st&&!adReady()?`<div class="ad-warn"><span>先在右上角「模型设置」里填上你的 API Key：可以用 Claude，也可以用 DeepSeek、通义千问、Kimi 等国内模型。</span><button class="btn sm" id="adGoSet">去设置</button></div>`:'';
  const cards=((AD.st&&AD.st.quick)||[]).map((q,i)=>`<button class="ad-card" data-q="${esc(q.id)}" style="animation-delay:${i*60}ms"${AD.running?' disabled':''}><b>${esc(q.title)}</b><small>${esc(q.desc)}</small></button>`).join('');
  return `<div class="ad-hello"><div class="ad-orb"></div><h2>你的数字资产顾问</h2><p>${intro}</p>${warn}<div class="ad-cards">${cards}</div></div>`;
}
function adUsage(){
  const u=AD.cur&&AD.cur.usage;
  $('#adUsage').textContent=u&&(u.input||u.output)?`本对话共用 输入 ${fmtTok(u.input)} · 输出 ${fmtTok(u.output)} token`:'';
}
function adRender(toBottom){
  const box=$('#adMsgs');
  $('#adTitle').textContent=AD.cur?AD.cur.title||'对话':'新对话';
  adUsage();
  if(!AD.cur||!AD.cur.view.length){
    box.innerHTML=adHello();
    $$('#adMsgs .ad-card').forEach(b=>b.onclick=()=>{const q=AD.st.quick.find(x=>x.id===b.dataset.q);if(q)adQuick(q.id);});
    const g=$('#adGoSet');if(g)g.onclick=()=>adSettings();
    return;
  }
  box.innerHTML=AD.cur.view.map((v,i)=>v.role==='user'?`<div class="ad-msg u">${esc(v.text)}</div>`:`<div class="ad-msg a" data-i="${i}">${adReplyHtml(v,i)}</div>`).join('');
  if(toBottom!==false)box.scrollTop=box.scrollHeight;
}
/** 只重画最后一条回答（流式输出时用）。 */
function adPaint(){
  if(AD.raf)return;
  AD.raf=requestAnimationFrame(()=>{
    AD.raf=0;if(!AD.cur||CUR!=='advisor')return;
    const box=$('#adMsgs'),v=AD.cur.view,i=v.length-1,r=v[i];
    if(!r||r.role!=='assistant'){adRender();return;}
    const near=box.scrollHeight-box.scrollTop-box.clientHeight<90;
    let el=box.querySelector(`.ad-msg.a[data-i="${i}"]`);
    if(!el){adRender();return;}
    el.innerHTML=adReplyHtml(r,i);
    adUsage();
    if(near)box.scrollTop=box.scrollHeight;
  });
}
$('#adMsgs').addEventListener('click',e=>{
  const s=e.target.closest('summary');
  if(s){const d=s.parentElement;const k=d.dataset.k;if(k){if(d.open)AD.open.delete(k);else AD.open.add(k);}return;}
  const cp=e.target.closest('[data-cp]');
  if(cp&&AD.cur){const r=AD.cur.view[+cp.dataset.cp];const t=(r.parts||[]).filter(p=>p.type==='text').map(p=>p.text).join('\n\n');
    navigator.clipboard.writeText(t).then(()=>toast('已复制','回答的文字已经复制，可以粘贴到笔记里。','ok',2500),()=>toast('没复制成功','可以选中文字后按 ⌘C / Ctrl+C。','warn',4000));}
});

async function adSend(text){
  text=String(text==null?$('#adText').value:text).trim();
  if(!text||AD.running)return;
  if(!AD.st)return;
  if(!AD.st.consent){adConsent();return;}
  if(!adReady()){adSettings();return;}
  AD.running=true;AD.pending=true;adButtons();SFX.blip();
  const fresh=!AD.cur;
  if(fresh)AD.cur={id:null,title:text.replace(/\s+/g,' ').slice(0,30),view:[],usage:{input:0,output:0,cached:0}};
  AD.cur.view.push({role:'user',text,time:Date.now()});
  if(text===$('#adText').value.trim())$('#adText').value='';
  adRender();
  try{
    const r=await call('advisorSend',{chatId:AD.cur.id,text});
    AD.cur.id=r.chatId;AD.pending=false;
    if(AD.running)try{AD.st=await call('advisorState');adHist();}catch(e){}
  }catch(e){
    AD.running=false;AD.pending=false;
    const v=AD.cur.view;if(v.length&&v[v.length-1].role==='user')v.pop();
    if(fresh&&!v.length)AD.cur=null;
    if(!$('#adText').value)$('#adText').value=text;
    adButtons();adRender();
    toast('没发出去',e.message,'warn',8000);
    if(e.code==='NO_KEY'||e.code==='CONFIG')adSettings();
    else if(e.code==='CONSENT')adConsent();
  }
}
function adQuick(id){const q=AD.st&&AD.st.quick.find(x=>x.id===id);if(q)adSend(q.prompt||q.title);}
async function adStop(){if(!AD.running)return;try{await call('advisorStop',AD.cur&&AD.cur.id||'');}catch(e){}}

if(ARK&&ARK.onAdvisor)ARK.onAdvisor(ev=>{
  if(AD.cur&&!AD.cur.id&&AD.pending&&ev.chatId)AD.cur.id=ev.chatId;
  const mine=AD.cur&&ev.chatId===AD.cur.id;
  if(ev.type==='idle'){
    AD.running=false;AD.pending=false;adButtons();
    call('advisorState').then(s=>{AD.st=s;adChrome();adHist();}).catch(()=>{});
    if(mine)call('advisorOpen',ev.chatId).then(c=>{if(AD.cur&&AD.cur.id===c.id){AD.cur=c;if(CUR==='advisor')adRender();}}).catch(()=>{});
    if(CUR!=='advisor'&&mine)toast('顾问回答好了','去「数字资产顾问」页看看。','ok',5000);
    return;
  }
  if(ev.type==='warn'){toast('顾问',ev.text,'warn',7000);return;}
  if(!mine)return;
  const v=AD.cur.view,last=v[v.length-1];
  if(ev.type==='reply'){if(last&&last.role==='assistant')v[v.length-1]=ev.reply;else v.push(ev.reply);adPaint();}
  else if(ev.type==='deltas'){if(last&&last.role==='assistant')for(const d of ev.items)adAppend(last,d.kind,d.text);adPaint();}
  else if(ev.type==='done'){AD.cur.usage=ev.usage;adUsage();}
});

/** 第一次用：说明顾问怎么用数据，点「知道了」才能用。 */
async function adConsent(){
  if(MODAL||!AD.st||AD.st.consent)return;
  const v=await modal('开始之前，请看一下','DIGITAL ASSET ADVISOR · 顾问怎么用你的数据',`<ul class="ad-consent">
    <li><b>只读。</b>顾问只能读备份库，没有任何能改动、删除备份文件的功能。</li>
    <li><b>会发给你选的模型服务商。</b>回答问题时，它会把查到的聊天片段发给你在「模型设置」里选的服务商（比如 Anthropic、DeepSeek）去分析。发出去之前，看起来像密码、密钥的内容会先遮住。服务商怎么处理这些内容，以它们自己的隐私政策为准。</li>
    <li><b>可以控制范围。</b>不想让顾问看到的项目，可以在左边「顾问能看的」里排除；你在 App 里删掉的会话默认不看。</li>
    <li><b>费用由你的 API 账户支付。</b>每次回答用了多少 token，页面上都会显示。</li>
    <li><b>只是建议。</b>顾问的分析可能有偏差，重要的决定请自己判断。</li></ul>`,
    [{label:'暂不使用',value:null},{label:'知道了，开始使用',primary:true,value:'ok'}]);
  if(v!=='ok'){if(CUR==='advisor')go('overview');return;}
  try{AD.st=await call('advisorSave',{consent:true});adChrome();adRender();if(!adReady())setTimeout(adSettings,300);}catch(e){toast('没保存上',e.message,'warn',6000);}
}

/** 模型设置。Key 只进不出：界面上只看得到末四位。 */
async function adSettings(){
  if(MODAL)return;
  try{AD.st=await call('advisorState');}catch(e){toast('读不到设置',e.message,'warn',6000);return;}
  const s=AD.st,P=s.presets;
  let prov=s.provider,depth=s.anthropic.depth,forgetA=false,forgetO=false;
  const keyPh=(k,dflt)=>k?`已保存 …${k.tail}${k.memoryOnly?'（只在内存里）':''}，不改就留空`:dflt;
  const html=`<div class="ad-set">
    <div class="ad-seg" id="asProv"><button data-p="anthropic">Claude 官方<small>Anthropic · 也可以填中转地址</small></button><button data-p="openai">国内模型 / OpenAI 兼容<small>DeepSeek · 通义千问 · Kimi · 智谱 …</small></button></div>
    <div id="asA" class="ad-set">
      <label>接口地址<input id="asABase" value="${esc(s.anthropic.base)}" spellcheck="false"><small>用官方地址就不用改；用中转服务就填中转地址（例如 https://xxx.com）</small></label>
      <label>API Key<input id="asAKey" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(keyPh(s.anthropic.key,'sk-ant-…（在 console.anthropic.com 创建）'))}">
        <span class="ad-keyrow"><small>用系统钥匙串加密保存在本机</small>${s.anthropic.key?'<button type="button" id="asAForget">不再保存这个 Key</button>':''}</span></label>
      <label>模型<div class="ad-row"><input id="asAModel" list="asAList" value="${esc(s.anthropic.model)}" spellcheck="false"><button type="button" class="btn sm" id="asAFetch">获取模型列表</button></div><datalist id="asAList"></datalist>
        <small>默认 ${esc(s.defaultModel)}。想省钱可以换 claude-sonnet-5-5。</small></label>
      <label>分析深度<div class="ad-seg" id="asDepth"><button type="button" data-d="standard">标准<small>更快、更省</small></button><button type="button" data-d="deep">深入<small>想得更多，适合做分析</small></button></div></label>
    </div>
    <div id="asO" class="ad-set">
      <label>服务商<select id="asOPre">${P.map(p=>`<option value="${esc(p.id)}"${p.id===s.openai.preset?' selected':''}>${esc(p.name)}</option>`).join('')}</select></label>
      <label>接口地址<input id="asOBase" value="${esc(s.openai.base)}" placeholder="https://…/v1" spellcheck="false"><small>选了服务商会自动填好；用别的兼容服务就填它的地址</small></label>
      <label>API Key<input id="asOKey" type="password" autocomplete="off" spellcheck="false" placeholder="${esc(keyPh(s.openai.key,'在服务商的控制台创建'))}">
        <span class="ad-keyrow"><small>用系统钥匙串加密保存在本机</small>${s.openai.key?'<button type="button" id="asOForget">不再保存这个 Key</button>':''}</span></label>
      <label>模型<div class="ad-row"><input id="asOModel" list="asOList" value="${esc(s.openai.model)}" placeholder="点右边获取，或者直接填模型名" spellcheck="false"><button type="button" class="btn sm" id="asOFetch">获取模型列表</button></div><datalist id="asOList"></datalist></label>
    </div>
    <div class="ad-test"><button type="button" class="btn sm" id="asTest">测试连接</button><span id="asTestR">只查一下模型列表，不花 token。</span></div>
    <div class="note">Key 只在发请求时用，界面上看不到完整的 Key；不会写进备份库，也不跟局域网同步。</div>
  </div>`;
  const p=modal('模型设置','MODEL · 用你自己的 API',html,[{label:'取消',value:null},{label:'保存',primary:true,value:'save'}]);
  const showProv=()=>{$$('#asProv button').forEach(b=>b.classList.toggle('on',b.dataset.p===prov));$('#asA').style.display=prov==='anthropic'?'':'none';$('#asO').style.display=prov==='openai'?'':'none';$('#asTestR').className='';$('#asTestR').textContent='只查一下模型列表，不花 token。';};
  const showDepth=()=>$$('#asDepth button').forEach(b=>b.classList.toggle('on',b.dataset.d===depth));
  $$('#asProv button').forEach(b=>b.onclick=()=>{prov=b.dataset.p;showProv();});
  $$('#asDepth button').forEach(b=>b.onclick=()=>{depth=b.dataset.d;showDepth();});
  $('#asOPre').onchange=()=>{const pr=P.find(x=>x.id===$('#asOPre').value)||{};
    if(pr.id!=='custom'){$('#asOBase').value=pr.base||'';$('#asOModel').value=pr.model||'';}
    $('#asOKey').placeholder=pr.noKey?'本机 Ollama 不用填':(s.openai.key&&pr.base===s.openai.base?keyPh(s.openai.key,''):'在服务商的控制台创建');};
  const fa=$('#asAForget');if(fa)fa.onclick=()=>{forgetA=!forgetA;fa.classList.toggle('on',forgetA);fa.textContent=forgetA?'保存时会忘掉这个 Key（点这里撤销）':'不再保存这个 Key';};
  const fo=$('#asOForget');if(fo)fo.onclick=()=>{forgetO=!forgetO;fo.classList.toggle('on',forgetO);fo.textContent=forgetO?'保存时会忘掉这个 Key（点这里撤销）':'不再保存这个 Key';};
  const override=()=>prov==='anthropic'
    ?{provider:'anthropic',base:$('#asABase').value.trim(),model:$('#asAModel').value.trim(),key:$('#asAKey').value.trim()||undefined}
    :{provider:'openai',preset:$('#asOPre').value,base:$('#asOBase').value.trim(),model:$('#asOModel').value.trim(),key:$('#asOKey').value.trim()||undefined};
  const res=(t,cls)=>{const el=$('#asTestR');el.className=cls||'';el.textContent=t;};
  const fetchModels=async(listSel,inputSel)=>{
    res('正在获取模型列表…');
    try{const L=await call('advisorModels',override());$(listSel).innerHTML=L.map(m=>`<option value="${esc(m.id)}">${esc(m.name&&m.name!==m.id?m.name:'')}</option>`).join('');
      res(L.length?`找到 ${L.length} 个模型。点「模型」输入框就能选。`:'服务商没有返回任何模型，可以直接填模型名。',L.length?'ok':'');
      if(L.length&&!$(inputSel).value)$(inputSel).value=L[0].id;$(inputSel).focus();}
    catch(e){res(e.message,'err');}
  };
  $('#asAFetch').onclick=()=>fetchModels('#asAList','#asAModel');
  $('#asOFetch').onclick=()=>fetchModels('#asOList','#asOModel');
  $('#asTest').onclick=async()=>{res('正在连接…');
    try{const r=await call('advisorTest',override());res(r.note||`连接成功，能用的模型有 ${r.count} 个${r.sample&&r.sample.length?'：'+r.sample.slice(0,4).join('、')+(r.count>4?' 等':''):''}。`,r.warn?'err':'ok');}
    catch(e){res(e.message,'err');}};
  showProv();showDepth();
  $$('.ad-set input').forEach(el=>el.addEventListener('keydown',e=>e.stopPropagation()));
  const v=await p;
  if(v!=='save')return;
  const patch={provider:prov,anthropic:{base:$('#asABase').value.trim(),model:$('#asAModel').value.trim(),depth},
    openai:{preset:$('#asOPre').value,base:$('#asOBase').value.trim(),model:$('#asOModel').value.trim()}};
  const ak=$('#asAKey').value.trim(),ok=$('#asOKey').value.trim();
  if(ak)patch.anthropicKey=ak;else if(forgetA)patch.anthropicKey='';
  if(ok)patch.openaiKey=ok;else if(forgetO)patch.openaiKey='';
  $('#asAKey').value='';$('#asOKey').value='';
  try{AD.st=await call('advisorSave',patch);adChrome();if(!AD.cur)adRender();
    toast('已保存',adReady()?`顾问会用 ${adProviderName()} · ${adModelName()} 回答。`:'还差 API Key 或模型名，填好才能开始。',adReady()?'ok':'warn',5000);
    for(const n of AD.st.notes||[])toast('提醒',n,'warn',8000);}
  catch(e){toast('没保存上',e.message,'warn',7000);}
}

/** 顾问能看的范围。 */
async function adScopeEdit(){
  if(MODAL||!AD.st)return;
  if(!AD.cat)try{AD.cat=await call('advisorProjects');}catch(e){}
  const s=JSON.parse(JSON.stringify(AD.st.scope)),c=(AD.cat&&AD.cat.counts)||{},projects=(AD.cat&&AD.cat.projects)||[];
  const ex=new Set(s.excludeProjects);
  const sw=(k,label,sub)=>`<div class="ad-sw"><span>${label}<small>${sub}</small></span><button type="button" class="tg-sw${s[k]?' on':''}" data-k="${k}"></button></div>`;
  const html=`<div class="ad-scope-m">
    ${sw('claude','Claude Code',`${c.claude||0} 条会话`)}${sw('codex','Codex',`${c.codex||0} 条会话`)}${sw('web','网页对话',`${c.web||0} 条（从分享链接导出的 ChatGPT、Claude 对话）`)}
    ${sw('notes','规则和记忆笔记',`${c.notes||0} 份（CLAUDE.md、AGENTS.md、项目记忆）`)}
    ${sw('includeDeleted','也看你在 App 里删掉的会话',`${c.deleted||0} 条，默认不看`)}
    <div>不让顾问看的项目（点一下排除，再点一下恢复）：</div>
    <div class="ad-pick">${projects.map((p,i)=>`<div data-i="${i}" class="${ex.has(p.key)?'x':''}"><i>${ex.has(p.key)?'✕':''}</i><span>${esc(p.label)}</span><em>${p.count} 条 · ${fmtStamp(p.last)}</em></div>`).join('')||'<div>还没有项目</div>'}</div>
  </div>`;
  const p=modal('顾问能看的范围','SCOPE · 不想让它看的就关掉',html,[{label:'取消',value:null},{label:'保存',primary:true,value:'save'}]);
  $$('.ad-scope-m .tg-sw').forEach(b=>b.onclick=()=>{s[b.dataset.k]=!s[b.dataset.k];b.classList.toggle('on',s[b.dataset.k]);});
  $$('.ad-pick div[data-i]').forEach(el=>el.onclick=()=>{const pr=projects[+el.dataset.i];if(ex.has(pr.key))ex.delete(pr.key);else ex.add(pr.key);const x=ex.has(pr.key);el.classList.toggle('x',x);el.querySelector('i').textContent=x?'✕':'';});
  if(await p!=='save')return;
  s.excludeProjects=[...ex];
  try{AD.st=await call('advisorSave',{scope:s});adScope();if(!AD.cur)adRender();toast('范围已更新','顾问之后查阅时就按新的范围来。','ok',4000);}
  catch(e){toast('没保存上',e.message,'warn',6000);}
}

$('#adSetBtn').onclick=()=>adSettings();
$('#adNew').onclick=()=>adNew();
$('#adScopeBtn').onclick=()=>adScopeEdit();
$('#adSend').onclick=()=>adSend();
$('#adStop').onclick=()=>adStop();
$('#adText').onkeydown=e=>{e.stopPropagation();if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&e.keyCode!==229){e.preventDefault();adSend();}};
$('#adText').oninput=()=>{const t=$('#adText');t.style.height='auto';t.style.height=Math.min(150,t.scrollHeight+2)+'px';};
VIEWS.advisor={enter(){adEnter();},primary(){$('#adText').focus();}};

/* ============================================================
   键盘：1-9、0 切换页面 · 空格 开始同步 · R 复位 · B 重播开场
   ============================================================ */
const ORDER=['overview','sync','codex','web','migrate','archive','timeline','security','settings','advisor'];
addEventListener('keydown',e=>{
  if(e.metaKey||e.ctrlKey||e.altKey)return;
  if(MODAL){if(e.key==='Escape')MODAL.close();return;}
  if(e.target&&(/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)||e.target.isContentEditable))return;
  if(e.key>='0'&&e.key<='9'){go(ORDER[e.key==='0'?9:+e.key-1]);}
  else if(e.key===' '||e.key==='Enter'){e.preventDefault();VIEWS[CUR]&&VIEWS[CUR].primary&&VIEWS[CUR].primary();}
  else if(e.key==='r'||e.key==='R'){$('#toasts').innerHTML='';VIEWS[CUR]&&VIEWS[CUR].reset&&VIEWS[CUR].reset();}
  else if(e.key==='b'||e.key==='B'){boot(true);}
});
addEventListener('contextmenu',e=>{if(!e.target.closest('input,textarea,.kv,.bub,.ad-msgs'))e.preventDefault();});

/* ============================================================
   主循环 / 启动
   ============================================================ */
function loop(n){const t=n/1000;BG.frame(t);const V=VIEWS[CUR];if(V&&V.frame)V.frame(t);requestAnimationFrame(loop);}

async function boot(replay=false){
  const b=$('#boot'),log=$('#bootlog'),bar=$('#bootbar i');
  const anim=replay||BOOT_ANIM;
  b.style.transition='none';b.classList.remove('gone');void b.offsetWidth;b.style.transition='';
  const an=$$('#boot .br1,#boot .br2,#boot .br3,#boot .bd,#boot h1,#boot .bs');
  an.forEach(e=>e.style.animation='none');void document.body.offsetWidth;an.forEach(e=>e.style.animation='');
  log.innerHTML='';bar.style.width='0';
  const line=(a,s,i,n)=>{log.insertAdjacentHTML('beforeend',`<div><span>${esc(a)}</span><b>${esc(s)}</b></div>`);bar.style.width=((i+1)/n*100)+'%';SFX.data();};
  const t0=performance.now();
  let err=null;
  if(!replay||!ST){try{await refresh();}catch(e){err=e;}}
  if(err){line('载入备份库','ERROR',0,1);$('#stL').innerHTML=`<i class="dot amber"></i>${esc(err.message)}`;
    setTimeout(()=>{b.classList.add('gone');toast('读取失败',err.message,'warn',9000);},1200);return;}
  const s=ST.status;
  const L_=[['载入备份库',s.sessions.length||s.history.length?'OK':'NEW'],[`映射 Claude 账号 ${ACC.map(a=>a.k).join(' · ')||'—'}`,'OK'],
    [`校验会话 ${s.withTranscript} / ${s.sessions.length}`,'OK'],[`挂载聊天正文 ${bytes(ST.vault.transcriptBytes).s}`,'OK'],['系统就绪','READY']];
  const step=anim?260:0,wait=anim?Math.max(0,700-(performance.now()-t0)):0;
  L_.forEach(([a,st],i)=>setTimeout(()=>line(a,st,i,L_.length),wait+i*step));
  setTimeout(()=>{b.classList.add('gone');go(CUR);
    setTimeout(()=>{
      if(!ST.live.accounts.length)toast('没有找到 Claude 的会话','这台电脑上还没有 Claude 桌面 App「Code」栏的会话数据。','warn',7000);
      else if(!s.sessions.length)toast('还没有备份','点总览页右上角的「全部备份」：把这台的 Claude、Codex 都存进备份库。','info',6500);
      else if(ST.sync&&!SYNCED)toast('Claude 可以同步',`备份里有 ${ST.sync.newRecords} 条会话当前登录的账号还没有，可以在 Claude 页点「同步到这台」`,'warn',6000);
      else if(ST.syncError&&ST.syncError.code==='EMPTY_ACCOUNT')toast('新账号还没有会话','先在 Claude 的「Code」栏随便开一个会话，再来同步。','warn',7000);
    },700);},wait+L_.length*step+(anim?450:0));
}
$('#boot').onclick=()=>{$('#boot').classList.add('gone');};

(async function start(){
  addEventListener('resize',fit);
  fit();requestAnimationFrame(loop);
  // 先读一次设置（音效、粒子、开场动画）
  try{ST=await call('state');buildAccounts();SYNCED=!!(ST.sync&&ST.sync.nothingToDo);
    setSfx(ST.prefs.sfx!==false,false);setBg(ST.prefs.particles!==false,false);BOOT_ANIM=ST.prefs.bootAnim!==false;$('#bootSw').classList.toggle('on',BOOT_ANIM);THEME_PREF=['dark','light','system'].includes(ST.prefs.theme)?ST.prefs.theme:'dark';themeSeg();renderChrome();}
  catch(e){}
  boot();
})();
