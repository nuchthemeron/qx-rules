/*
 * 节点测速（Quantumult X event-interaction）
 * 长按节点 / 策略组 → 单线程测速 / 多线程测速。请求指定走该节点，不受分流规则影响。
 *
 * 两个文件，同一份代码（node-speed-multi.js 由本文件把 MULTI 改成 true 生成）：
 *   node-speed.js        单线程：一条连接能跑多快（看视频、下载基本是这种）
 *   node-speed-multi.js  4 线程：把瓶颈跑满（本地宽带或 VPS 端口，取小的那个）
 *   多线程版取该节点 24h 内的单线程结果算 多/单：≥1.8 单连接受限（调 BBR / TCP 缓冲有用），≈1 到带宽上限
 *
 * 流程（约 16–17s，QX 交互脚本约 18–22s 会被掐成 No results，18.5s 兜底出结果）：
 *   延迟  QX 自带 url_latency_benchmark（TCP / HTTP）+ 经节点 HTTP ping（空载 / 最低 / 抖动）+ 完整 HTTPS 请求
 *   下载  单线程 8.5s / 多线程 6.5s；上传 5s / 4.5s；跑的同时 ping，得到 下载中 / 上传中 延迟
 *   算法  参照 speed.cloudflare.com：连续拉块、每块扣掉固定开销只算传输时间、按 0.5s 分格去掉第 1 秒取 P90
 *         QX 每个请求都新开代理连接，所以块大小 ≥ 1.5s 且 ≥ 3 倍固定开销
 *   历史  每节点只留最近一次单 / 多线程结果，最多 30 个节点（$prefs）
 *
 * 参数（脚本地址 # 后，& 连接）：color=0..3 颜色档位（默认 0：只标异常）；up=0 不测上传；th=4 线程数（2–8）
 */

const POLICY = typeof $environment !== 'undefined' && $environment.params ? $environment.params : '';
const NAME = POLICY || '当前分流';
const ARGS = parseArgs();
const MULTI = ARGS.mode === 'multi'; // node-speed-multi.js 里固定为 true
const DO_UP = ARGS.up !== '0';
const THREADS = clamp(Number(ARGS.th) || 4, 2, 8);
// 时长拉到 QX 时限内的上限；多线程每块收尾更拖，给上传多留余量
const SEC = MULTI ? { down: 6.5, up: 4.5 } : { down: 8.5, up: 5 };
// QX 对 event-interaction 脚本有时限（实测完整版 ~22s 会被掐掉，显示 No results），总时长压在 17s 内
const T0 = Date.now();
const DEADLINE = T0 + 17500;
const CHUNK = { down: [5e5, 20e6], up: [2e5, 8e6] }; // 单块上下限（控制内存）
const CF = 'https://speed.cloudflare.com';
const BROWSER = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  Referer: CF + '/',
  Origin: CF,
};
const FALLBACK_DL = 'https://cachefly.cachefly.net/10mb.test';
const HIST_KEY = 'node_speed_history_v1';

function parseArgs() {
  try {
    const p = ($environment.sourcePath || '').split('#')[1] || '';
    return Object.fromEntries(p.split('&').filter(Boolean).map((kv) => kv.split('=').map(decodeURIComponent)));
  } catch (e) { return {}; }
}
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }
function median(a) { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function pct(a, p) { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; }
function rnd() { return Math.random().toString(36).slice(2, 10); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fetch(url, opt = {}) {
  const req = { url, method: opt.method || 'GET', headers: { 'Cache-Control': 'no-cache', ...(url.startsWith(CF) ? BROWSER : {}), ...(opt.headers || {}) }, timeout: opt.timeout || 5000 };
  if (opt.body != null) req.body = opt.body;
  if (POLICY) req.opts = { policy: POLICY };
  const t0 = Date.now();
  return $task.fetch(req).then((resp) => ({ resp, ms: Date.now() - t0 }));
}
function header(resp, name) {
  const h = resp.headers || {};
  const k = Object.keys(h).find((x) => x.toLowerCase() === name);
  return k ? h[k] : '';
}
function serverTiming(resp) {
  const st = header(resp, 'server-timing') || '';
  const dur = (st.match(/cfSpeedWorker;dur=([\d.]+)/) || [])[1];
  const l4 = (st.match(/cfL4;desc="\?([^"]+)"/) || [])[1];
  const q = {};
  if (l4) l4.split('&').forEach((kv) => { const [k, v] = kv.split('='); q[k] = Number(v); });
  return { dur: Number(dur) || 0, l4: l4 ? q : null };
}

// ---------- 延迟 ----------
// $task.fetch 每次都新开一条代理连接（不复用），所以一次 HTTPS 请求 = 到节点握手 + 节点到 CF 的 TCP/TLS 握手 + 请求。
// 因此分两种测：
//   https：CF __down?bytes=0，完整 HTTPS 请求耗时（也用来从下载块里扣掉固定开销）
//   http ：http://cp.cloudflare.com/generate_204，少一次 TLS，更接近「经节点的往返」，空载 / 满载对比都用它
const PING_HTTP = 'http://cp.cloudflare.com/generate_204';
async function ping(timeout, kind = 'http') {
  if (kind === 'http') {
    const { resp, ms } = await fetch(`${PING_HTTP}?r=${rnd()}`, { timeout, method: 'HEAD' });
    if (resp.statusCode !== 204 && resp.statusCode !== 200) throw new Error('HTTP ' + resp.statusCode);
    return { ms };
  }
  const { resp, ms } = await fetch(`${CF}/__down?bytes=0&r=${rnd()}`, { timeout });
  if (resp.statusCode !== 200) throw new Error('HTTP ' + resp.statusCode);
  const st = serverTiming(resp);
  return { ms: Math.max(1, ms - st.dur), st, ray: header(resp, 'cf-ray') };
}
async function idleLatency() {
  const https = [];
  let l4 = null, colo = '', lost = 0;
  // 限时：高延迟节点（单次 HTTPS 2s+）不能让测延迟吃掉下载时间
  const tA = Date.now();
  for (let i = 0; i < 3 && (i === 0 || Date.now() - tA < 1200); i++) {
    try {
      const p = await ping(4000, 'cf');
      https.push(p.ms);
      if (p.st.l4) l4 = p.st.l4;
      if (p.ray && p.ray.includes('-')) colo = p.ray.split('-').pop();
    } catch (e) { if (i === 0) return null; }
  }
  const list = [];
  const tB = Date.now();
  for (let i = 0; i < 6 && (i < 2 || Date.now() - tB < 1800); i++) {
    try { list.push((await ping(3000, 'http')).ms); } catch (e) { lost++; }
  }
  if (!list.length) list.push(...https); // generate_204 不通时退回 https 数据
  const diffs = list.slice(1).map((v, i) => Math.abs(v - list[i]));
  return {
    https: Math.round(median(https)),
    med: Math.round(median(list)), min: Math.min(...list), jitter: Math.round(median(diffs)),
    lost, n: list.length + lost, l4, colo,
  };
}
// QX 自己的「URL 延迟测试」：返回 [TCP, HTTP]，就是节点列表右边那两个数
async function qxBench() {
  if (typeof $configuration === 'undefined' || !POLICY) return null;
  const race = (p) => Promise.race([p, sleep(6000).then(() => null)]);
  try {
    let leaf = POLICY;
    const st = await race($configuration.sendMessage({ action: 'get_policy_state', content: POLICY }));
    const chain = st && st.ret && st.ret[POLICY];
    if (Array.isArray(chain) && chain.length) leaf = chain[chain.length - 1];
    const r = await race($configuration.sendMessage({ action: 'url_latency_benchmark', content: [leaf] }));
    const v = r && r.ret && r.ret[leaf];
    return Array.isArray(v) ? { tcp: v[0], http: v[1], leaf } : null;
  } catch (e) { return null; }
}
async function withLoadedPing(work) {
  const pings = [];
  let done = false;
  const pinger = (async () => {
    await sleep(800); // 等线程爬起来
    while (!done) {
      try { const p = await ping(3000, 'http'); if (!done) pings.push(p.ms); } catch (e) { /* 拥塞超时 */ }
      await sleep(150);
    }
  })();
  let result;
  try { result = await work(); } finally { done = true; }
  await Promise.race([pinger, sleep(600)]);
  return { result, loaded: pings.length ? Math.round(median(pings)) : null };
}

// ---------- 传输 ----------
let dlSource = 'CF';
let UP_BUF = '';
async function downOnce(bytes) {
  if (dlSource === 'CF') {
    let r = await fetch(`${CF}/__down?bytes=${bytes}&r=${rnd()}`, { timeout: 12000 });
    if (r.resp.statusCode === 403 || r.resp.statusCode === 429) { await sleep(400); r = await fetch(`${CF}/__down?bytes=${bytes}&r=${rnd()}`, { timeout: 12000 }); }
    if (r.resp.statusCode === 200) {
      const got = (r.resp.bodyBytes && r.resp.bodyBytes.byteLength) || (r.resp.body ? r.resp.body.length : 0) || bytes;
      return { bytes: got, ms: Math.max(30, r.ms - serverTiming(r.resp).dur) };
    }
    if (r.resp.statusCode !== 403 && r.resp.statusCode !== 429) throw new Error('下载 HTTP ' + r.resp.statusCode);
    dlSource = 'CacheFly';
  }
  const { resp, ms } = await fetch(`${FALLBACK_DL}?r=${rnd()}`, { timeout: 15000 });
  if (resp.statusCode !== 200) throw new Error('CF 403，备用源 HTTP ' + resp.statusCode);
  return { bytes: (resp.bodyBytes && resp.bodyBytes.byteLength) || (resp.body ? resp.body.length : 0) || 10485760, ms };
}
async function upOnce(bytes) {
  if (UP_BUF.length < bytes) UP_BUF = '0'.repeat(CHUNK.up[1]);
  const { resp, ms } = await fetch(`${CF}/__up?r=${rnd()}`, { method: 'POST', body: UP_BUF.slice(0, bytes), headers: { 'Content-Type': 'text/plain' }, timeout: 12000 });
  if (resp.statusCode !== 200) throw new Error('上传 HTTP ' + resp.statusCode);
  return { bytes, ms: Math.max(30, ms - serverTiming(resp).dur) };
}

// threads 个线程各自连续传 seconds 秒；返回平均 / 稳定(P90) / 0.5s 粒度曲线
async function runWindow(kind, threads, seconds, rtt = 0) {
  const once = kind === 'down' ? downOnce : upOnce;
  const [minC, maxC0] = CHUNK[kind];
  const maxC = threads > 1 ? Math.min(maxC0, kind === 'down' ? 8e6 : 4e6) : maxC0; // 多线程时单块小一点，控制内存
  const t0 = Date.now();
  const end = Math.min(t0 + seconds * 1000, DEADLINE - 1200);
  if (end - t0 < 1500) throw new Error('时间不够，跳过');
  const chunks = [];
  const lastEnd = [];
  let err = '';
  let totalFails = 0;
  async function worker(i) {
    let size = kind === 'down' ? 1e6 : 3e5;
    let fails = 0;
    lastEnd[i] = 0;
    while (Date.now() < end) {
      try {
        const r = await once(size);
        const e = Date.now() - t0;
        const flow = Math.max(r.ms * 0.3, r.ms - rtt); // 同 CF：扣掉首字节等待（≈1 个 RTT），只算数据在流动的时间
        chunks.push({ s: e - flow, e, bytes: r.bytes });
        lastEnd[i] = e;
        const left = Math.max(300, end - Date.now());
        // 每块至少 1.5s，且 ≥ 3 倍固定开销：QX 每个请求都新开连接，高延迟节点块太小会一半时间在握手
        const target = Math.min(4000, Math.max(1500, rtt * 3));
        size = clamp(Math.round((r.bytes / flow) * Math.min(target, left)), minC, maxC);
      } catch (e) { err = e.message || String(e); totalFails++; if (++fails >= 2) break; }
    }
  }
  await Promise.all(Array.from({ length: threads }, (_, i) => worker(i)));
  if (!chunks.length) throw new Error(err || '无数据');
  const cut = Math.max(500, Math.min(...lastEnd.filter((x) => x > 0))); // 所有线程都在跑的时段
  const BIN = 500;
  const nb = Math.ceil(cut / BIN);
  const bins = new Array(nb).fill(0);
  for (const c of chunks) {
    const rate = c.bytes / Math.max(1, c.e - c.s);
    for (let b = Math.floor(Math.max(0, c.s) / BIN); b < nb && b * BIN < c.e; b++) {
      const ov = Math.min(c.e, (b + 1) * BIN, cut) - Math.max(c.s, b * BIN);
      if (ov > 0) bins[b] += rate * ov;
    }
  }
  if (bins.length > 3) bins.pop(); // 最后一格是截断的半格
  const mbps = bins.map((B) => (B * 8) / BIN / 1000);
  const total = chunks.reduce((a, c) => a + c.bytes, 0);
  const inCut = bins.reduce((a, b) => a + b, 0);
  const cutUsed = bins.length * BIN;
  const steady = mbps.length > 2 ? pct(mbps.slice(2), 0.9) : Math.max(...mbps);
  const peak = Math.max(...mbps);
  const rampIdx = mbps.findIndex((v) => v >= steady * 0.8);
  return { avg: (inCut * 8) / cutUsed / 1000, steady, peak, ramp: rampIdx < 0 ? null : (rampIdx + 1) * BIN / 1000, curve: mbps, total, secs: (Date.now() - t0) / 1000, err, fails: totalFails };
}

// ---------- 历史 ----------
function loadHist() { try { return JSON.parse($prefs.valueForKey(HIST_KEY) || '{}'); } catch (e) { return {}; } }
function saveHist(h, rec) {
  h[NAME] = rec;
  const t = (r) => Math.max(r.ts || 0, r.tsN || 0);
  const keep = Object.entries(h).sort((a, b) => t(b[1]) - t(a[1])).slice(0, 30);
  try { $prefs.setValueForKey(JSON.stringify(Object.fromEntries(keep)), HIST_KEY); } catch (e) {}
}
function ago(ts) {
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 60 ? m + ' 分钟前' : m < 1440 ? Math.round(m / 60) + ' 小时前' : Math.round(m / 1440) + ' 天前';
}

// ---------- 分析 ----------
function analyze(d) {
  const a = {};
  const ref1 = d.d1 ? d.d1.steady : d.ref1 ? d.ref1.dl : null;
  if (ref1 && d.dN) {
    const r = d.dN.steady / Math.max(0.1, ref1);
    a.ratio = r;
    if (r >= 1.8) a.verdict = { k: 'single', t: '单连接受限', short: '多线程能跑满，单条 TCP 拉不满 → 调 BBR / TCP 缓冲有用', s: `多线程能到 ${fmt(d.dN.steady)}，单线程只有 ${fmt(ref1)}。高延迟下单条 TCP 拉不满，VPS 上调 BBR / TCP 缓冲区会有用` };
    else if (r >= 1.3) a.verdict = { k: 'mild', t: '单连接略受限', short: '单连接还有一点提升空间', s: `多线程比单线程高 ${Math.round((r - 1) * 100)}%，单连接还有一点提升空间` };
    else a.verdict = { k: 'cap', t: '已到带宽上限', short: '瓶颈在线路 / 端口带宽，调 TCP 意义不大', s: `多线程和单线程差不多，瓶颈在线路或某一端带宽，调 TCP 意义不大` };
  }
  return a;
}

// ---------- 渲染 ----------
const C = { good: '#30D158', mid: '#FF9F0A', bad: '#FF453A', dim: '#8E8E93' };
const CFO = '#F6821F'; // CF 橙，速度曲线用
const hi = (v, a, b) => (v >= a ? C.good : v >= b ? C.mid : C.bad);
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function sp(t, size, color, weight, mono) {
  return `<span style="font-size:${size}px;${color ? 'color:' + color + ';' : ''}${weight ? 'font-weight:' + weight + ';' : ''}${mono ? 'font-family:Menlo,monospace;' : ''}">${t}</span>`;
}
function fmt(n) { return n == null ? '–' : n >= 100 ? n.toFixed(0) : n.toFixed(1); }
function spark(curve, width = 16) {
  if (!curve || !curve.length) return '';
  const bars = '▁▂▃▄▅▆▇█';
  const step = Math.max(1, Math.ceil(curve.length / width));
  const pts = [];
  for (let i = 0; i < curve.length; i += step) pts.push(Math.max(...curve.slice(i, i + step)));
  const mx = Math.max(...pts) || 1;
  return pts.map((v) => bars[Math.min(7, Math.floor((v / mx) * 7.99))]).join('');
}
function prevLine(d) {
  const p = d.prev;
  const cur = MULTI ? d.dN : d.d1;
  const pv = p && (MULTI ? p.dlN : p.dl);
  const pts = p && (MULTI ? p.tsN : p.ts);
  if (!pv || !cur || !pts) return '';
  const diff = Math.round(((cur.steady - pv) / pv) * 100);
  const ar = Math.abs(diff) < 10 ? '≈' : diff > 0 ? '▲' : '▼';
  const col = Math.abs(diff) < 10 ? C.dim : diff > 0 ? C.good : C.bad;
  const lat = MULTI ? p.latN : p.lat;
  return sp(`上次 ${fmt(pv)} Mbps${lat ? ' · ' + lat + ' ms' : ''} · ${ago(pts)} `, 10, C.dim) + sp(`${ar}${Math.abs(diff)}%`, 10, col, '600');
}
function othersLines(d, n = 3) {
  const key = MULTI ? 'dlN' : 'dl';
  return Object.entries(d.hist || {}).filter(([k, r]) => k !== NAME && r[key]).sort((a, b) => b[1][key] - a[1][key]).slice(0, n)
    .map(([k, r]) => sp(esc(k) + ' ', 10, C.dim) + sp(fmt(r[key]), 10, hi(r[key], 50, 10), '600'));
}
function footer(d) {
  const t = [];
  if (d.idle && d.idle.colo) t.push('CF ' + esc(d.idle.colo));
  if (d.idle && d.idle.l4 && d.idle.l4.min_rtt) t.push(`落地→CF ${(d.idle.l4.min_rtt / 1000).toFixed(1)}ms`);
  if (dlSource !== 'CF') t.push('下载走备用源');
  const mb = [d.d1, d.dN, d.u1, d.uN].reduce((a, x) => a + (x ? x.total : 0), 0) / 1e6;
  t.push(`${((Date.now() - d.start) / 1000).toFixed(0)}s · ${mb.toFixed(0)}MB`);
  return sp(t.join(' · '), 9, C.dim);
}
// 排版（模板 1 · 分层）：Apple 风格，三级字号 / 灰阶拉开层次，颜色表达状态
const HAIR = sp('──────────────────', 7, '#3A3A3C');
const W2 = '#E5E5EA', W3 = '#AEAEB2';
const t2 = (t, c) => sp(t, 15, c || '', '600');          // 关键数值
const t3 = (t, c) => sp(t, 12, c || W3, '500');          // 次要数值
const lb = (t) => sp(t, 10, C.dim);                     // 标签
const dotj = lb('&nbsp;&nbsp;·&nbsp;&nbsp;');
function common(d) {
  return { dl: MULTI ? d.dN : d.d1, ul: MULTI ? d.uN : d.u1, i: d.idle, mode: MULTI ? `${THREADS} 线程` : '单线程' };
}
function verdictLines(d, a, small) {
  const L = [];
  if (MULTI && !a.verdict && (d.dN)) L.push(lb('先跑一次单线程，会给出 多/单 比值'));
  if (a.verdict) {
    const vc = a.verdict.k === 'cap' ? C.good : a.verdict.k === 'mild' ? C.mid : C.bad;
    L.push(sp('● ', 10, vc) + sp(a.verdict.t, small ? 12 : 13, W2, '600') + (a.ratio ? lb(`&nbsp;&nbsp;多/单 ×${a.ratio.toFixed(1)}`) : ''));
    if (!small) L.push(lb(a.verdict.short));
  }
  return L;
}
function tail(d) {
  const L = [];
  const pl = prevLine(d);
  const o = othersLines(d, 2);
  if (pl) L.push(pl);
  if (o.length) L.push(o.join(sp('&nbsp;·&nbsp;', 10, C.dim)));
  L.push(footer(d));
  return L;
}
const wrapA = (L) => `<p style="text-align:center;font-family:-apple-system,'SF Pro Text','PingFang SC';line-height:1.5">${L.filter(Boolean).join('<br>')}</p>`;

// ---- 颜色档位 color=0..3：0 只标异常；1 关键值淡彩；2 关键值全彩 + 次要淡彩；3 全部全彩、主数字也上色 ----
const LVL = clamp(Number(ARGS.color == null ? 0 : ARGS.color) || 0, 0, 3);
const SOFT = { good: '#9FDDB0', mid: '#F5C98A', bad: '#F59E97' };
function tone(k, tier) { // k: 'good' | 'mid' | 'bad'
  const full = { good: C.good, mid: C.mid, bad: C.bad }[k];
  const soft = SOFT[k];
  const warnOnly = k === 'good' ? '' : null;
  if (tier === 'hero') return LVL >= 3 ? full : '';
  if (tier === 'key') return LVL === 0 ? (warnOnly ?? full) : LVL === 1 ? soft : full;
  /* sub */ return LVL <= 1 ? (warnOnly ?? (LVL === 0 ? full : soft)) : LVL === 2 ? soft : full;
}
const cLo = (v, a, b, tier) => (v == null ? '' : tone(v <= a ? 'good' : v <= b ? 'mid' : 'bad', tier));
const cHi = (v, a, b, tier) => (v == null ? '' : tone(v >= a ? 'good' : v >= b ? 'mid' : 'bad', tier));
const sub = (t, c) => t3(t, c || W3);

function render(d, a) {
  const { dl, ul, i, mode } = common(d);
  const L = [sp(esc(NAME), 13, C.dim, '600')];
  if (dl) {
    const hc = cHi(dl.steady, 50, 10, 'hero');
    L.push(lb('下载 · ' + mode));
    L.push(sp(fmt(dl.steady), 46, hc, '600') + sp(' Mbps', 15, C.dim));
    L.push(sp(spark(dl.curve, 20), 10, CFO, null, true));
    const st = [lb('平均 ') + sub(fmt(dl.avg), cHi(dl.avg, 50, 10, 'sub')), lb('峰值 ') + sub(fmt(dl.peak), cHi(dl.peak, 50, 10, 'sub'))];
    if (dl.ramp != null) st.push(lb('爬坡 ') + sub(dl.ramp.toFixed(1) + 's', cLo(dl.ramp, 2, 4, 'sub')));
    if (dl.fails) st.push(lb('失败 ') + sub(dl.fails, C.bad));
    L.push(st.join(dotj));
    const sb = [];
    if (ul) sb.push(lb('上传 ') + t2(fmt(ul.steady), cHi(ul.steady, 10, 3, 'key')));
    if (MULTI && d.ref1) sb.push(lb('单线程 ') + t2(fmt(d.ref1.dl), cHi(d.ref1.dl, 50, 10, 'key')) + lb(' ' + ago(d.ref1.ts)));
    if (sb.length) L.push(sb.join(dotj));
  } else {
    L.push(sp('下载失败', 22, C.bad, '600'));
    if (d.dlErr) L.push(lb(esc(d.dlErr)));
  }
  L.push(HAIR);
  if (i) {
    const ld = (v) => (v == null ? '' : cLo(v - i.med, 100, 300, 'sub'));
    L.push(lb('空载延迟 ') + t2(i.med + '', cLo(i.med, 200, 400, 'key')) + lb(' ms') + dotj + lb('抖动 ') + t2(i.jitter + '', cLo(i.jitter, 30, 80, 'key')));
    const r = [];
    if (d.dlLoaded != null) r.push(lb('下载中 ') + sub(d.dlLoaded, ld(d.dlLoaded)));
    if (d.upLoaded != null) r.push(lb('上传中 ') + sub(d.upLoaded, ld(d.upLoaded)));
    r.push(lb('最低 ') + sub(i.min, cLo(i.min, 200, 400, 'sub')));
    L.push(r.join(dotj));
    const r3 = [];
    if (d.qx) r3.push(lb('QX ') + sub(d.qx.tcp < 0 ? '–' : d.qx.tcp, cLo(d.qx.tcp, 80, 200, 'sub')) + lb(' / ') + sub(d.qx.http < 0 ? '–' : d.qx.http, cLo(d.qx.http, 100, 250, 'sub')));
    r3.push(lb('HTTPS ') + sub(i.https, cLo(i.https, 600, 1200, 'sub')));
    if (i.lost) r3.push(lb('丢 ') + sub(`${i.lost}/${i.n}`, C.bad));
    L.push(r3.join(dotj));
  } else L.push(sp('连不上测速点', 15, C.bad, '600'));
  const v = verdictLines(d, a);
  if (v.length) { L.push(HAIR); L.push(...v); }
  L.push(HAIR);
  L.push(...tail(d));
  return wrapA(L);
}

// ---------- 主流程 ----------
function persist(d) {
  if (d.saved || !d.idle) return;
  d.saved = true;
  const rec = { ...(d.prev || {}) };
  if (d.d1) Object.assign(rec, { dl: +d.d1.steady.toFixed(1), up: d.u1 ? +d.u1.steady.toFixed(1) : null, lat: d.idle.med, ts: Date.now() });
  if (d.dN) Object.assign(rec, { dlN: +d.dN.steady.toFixed(1), upN: d.uN ? +d.uN.steady.toFixed(1) : null, latN: d.idle.med, tsN: Date.now() });
  if (d.d1 || d.dN) saveHist(d.hist, { ...rec, ts: rec.ts || 0 });
}
let DONE = false;
let CUR = null;
async function main() {
  const d = { start: T0 };
  CUR = d;
  d.hist = loadHist();
  d.prev = d.hist[NAME];
  // 多线程模式：拿这个节点 24 小时内的单线程结果来算比值（开头就取，兜底出结果时也能用）
  if (MULTI && d.prev && d.prev.dl && d.prev.ts && Date.now() - d.prev.ts < 864e5) d.ref1 = { dl: d.prev.dl, ts: d.prev.ts };
  const benchP = qxBench();
  d.idle = await idleLatency();
  if (d.idle) {
    const th = MULTI ? THREADS : 1;
    try {
      const r = await withLoadedPing(() => runWindow('down', th, SEC.down, d.idle.https));
      if (MULTI) d.dN = r.result; else d.d1 = r.result;
      d.dlLoaded = r.loaded;
    } catch (e) { d.dlErr = e.message || String(e); }
    if (DO_UP && (d.d1 || d.dN)) {
      try {
        const r = await withLoadedPing(() => runWindow('up', th, SEC.up, d.idle.https));
        if (MULTI) d.uN = r.result; else d.u1 = r.result;
        d.upLoaded = r.loaded;
      } catch (e) { d.upErr = e.message || String(e); }
    }
  }
  d.qx = await Promise.race([benchP, sleep(300).then(() => null)]);
  const a = analyze(d);
  persist(d);
  const html = render(d, a);
  console.log('[节点测速] ' + NAME + ' ' + JSON.stringify({ idle: d.idle, d1: d.d1 && d.d1.steady, dN: d.dN && d.dN.steady, u1: d.u1 && d.u1.steady, uN: d.uN && d.uN.steady, dlLoaded: d.dlLoaded, upLoaded: d.upLoaded, src: dlSource }));
  return { title: '', htmlMessage: html, _d: d, _a: a };
}

if (typeof module !== 'undefined' && module.exports && typeof $task === 'undefined') {
  module.exports = { render, analyze, main };
} else {
  const finish = (o) => { if (DONE) return; DONE = true; $done(o); };
  // 兜底：18.5s 还没结束就用已有数据出结果，避免被 QX 掐掉成 No results
  setTimeout(() => {
    if (DONE || !CUR) return;
    try { persist(CUR); finish({ title: '', htmlMessage: render(CUR, analyze(CUR)) }); } catch (e) { finish({ title: '', htmlMessage: '<p>超时</p>' }); }
  }, 18500);
  main().then((r) => finish({ title: r.title, htmlMessage: r.htmlMessage }))
    .catch((e) => finish({ title: '节点测速出错', htmlMessage: `<p style="text-align:center">${esc(e && e.message ? e.message : e)}</p>` }));
}
