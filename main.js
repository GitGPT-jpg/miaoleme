const { app, BrowserWindow, Tray, Menu, ipcMain, Notification, screen, nativeImage, globalShortcut, dialog, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const genChildren = new Set();

// 单实例：避免双开导致两只桌宠、重复提醒与并发写状态
//
// 锁被强杀后不会自动清理：锁里记的 PID 若被系统复用给别人，Chromium 会误判
// 「已有实例在跑」，新实例立刻退出——用户只看到双击图标没反应。
// 所以拿不到锁时先确认锁里的进程是否还活着：死了就清掉陈旧锁再试一次。
function clearStaleSingletonLock() {
  try {
    const ud = app.getPath('userData');
    const link = path.join(ud, 'SingletonLock');
    const target = fs.readlinkSync(link);          // 形如 hostname-1234
    const pid = Number(String(target).split('-').pop());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);                        // 进程还在：是真的在跑
      return false;
    } catch (err) {
      if (err && err.code === 'EPERM') return false; // 别人的进程，判定不了就别动
    }
    for (const f of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try { fs.unlinkSync(path.join(ud, f)); } catch (e) { /* ignore */ }
    }
    console.warn('[singleton] 清理了上次退出留下的陈旧锁（pid ' + pid + '）');
    return true;
  } catch (err) {
    return false;
  }
}

if (!app.requestSingleInstanceLock()) {
  if (!clearStaleSingletonLock() || !app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
}
app.on('second-instance', () => { try { openPanel(); } catch (e) { /* not ready yet */ } });

// ---------- 数据持久化 ----------
// 改名迁移（零度突破 → 喵了么）：把旧应用数据目录的内容搬到新目录，保留用户的桌宠/设置
(function migrateLegacyUserData() {
  const current = app.getPath('userData');
  const legacyNames = ['zerobreak-desktop-pet', '零度突破'];
  for (const legacy of legacyNames) {
    const legacyDir = path.join(path.dirname(current), legacy);
    if (legacyDir === current || !fs.existsSync(legacyDir)) continue;
    if (fs.existsSync(path.join(current, 'zerobreak-store.json'))) continue; // 新目录已有数据，不覆盖
    try {
      fs.cpSync(legacyDir, current, { recursive: true });
      console.log('[migrate] copied legacy userData from', legacy);
    } catch (e) {
      console.error('[migrate] failed', e && e.message);
    }
  }
})();

const STORE_FILE = path.join(app.getPath('userData'), 'zerobreak-store.json');

const { normalizeState, readState, ACTION_KEYS } = require('./lib/store');
const { mealSlotAt, mealEligible, inDndWindow, meetingNotice, ddlNotice, clearMarks, dateKey, feedPlan } = require('./lib/schedule');
const feedDomain = require('./lib/feed');
const { sniffImageType, planUploadCopies, sniffImageTypeOfFile } = require('./lib/upload');
const { UPLOAD_MAX_EDGE, shouldNormalize } = require('./lib/normalize');
const { classifyGenError, validateImageBuffer, deriveJobStatus, extractImageBase64 } = require('./lib/gen');
const { createGenJob } = require('./lib/genjob');
const { clampToArea, isInsideAnyDisplay } = require('./lib/geometry');
const { restorePomodoro, pomoSnapshot } = require('./lib/pomodoro');
const { buildBundledSequences, ACTION_META, WALK, earName, ACTION_LABELS, SELF_ACTION_KEYS, BEHAVIOR_LABELS } = require('./lib/sequences');
const arrowDomain = require('./lib/arrow');
const { alphaBBox, alphaStats, heightScale, seqCanvas, seqPlacements, needsKeying, keyOutBackground } = require('./lib/frameNorm');
const { pickOrphanFrames, planRecovery, frameTs, shouldRestoreRunSeq } = require('./lib/recover');
const { RUN_FRAMES, RUN_FRAME_MS, orderRunCycle } = require('./lib/run');
// 提示词只有一份（lib/prompts.js），tools/gen-frames.js 共用，避免两边漂移
const {
  IDLE: GEN_IDLE_PROMPT,
  WALK: GEN_WALK_PROMPT,
  ACTIONS: GEN_ACTION_PROMPTS,
  RUN_KEYS,
  RUN_TASKS: GEN_RUN_TASKS
} = require('./lib/prompts');
const { analyzeFrame } = require('./lib/frameQuality');
const intimacyDomain = require('./lib/intimacy');

function loadState() {
  const res = readState(STORE_FILE);
  if (res.corruptionBackup) {
    console.error('[store] 状态文件损坏，已备份到', res.corruptionBackup);
  }
  const st = res.state;
  // 第一次相遇的时间：老用户取最早那张上传照片/生成帧的时间。
  // 状态文件是「临时文件 + 改名」写的，每次保存都会换新 inode，birthtime 永远是今天，
  // 直接用它会让「一起 N 天」永远是 1 天。
  // 只有「按最早照片算出来」的值才算数：早期版本用状态文件的 birthtime，
  // 而状态文件每次保存都会换 inode → 那个值永远等于今天，得重算。
  if (!st.stats.firstMetTs || st.stats.firstMetSource !== 'asset') {
    st.stats.firstMetTs = firstMetGuess();
    st.stats.firstMetSource = 'asset';
  }
  return st;
}

// 猜「第一次相遇」的时刻：最早那张上传照片/生成帧的时间；都没有就用现在
function firstMetGuess() {
  try {
    const dir = path.dirname(STORE_FILE);
    let oldest = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!/^(pet-ref|pet-gen)-.*\.(png|jpg|jpeg)$/i.test(f)) continue;
      try {
        const m = fs.statSync(path.join(dir, f)).mtimeMs;
        if (m && (!oldest || m < oldest)) oldest = m;
      } catch (e) { /* ignore */ }
    }
    if (oldest) return oldest;
  } catch (e) { /* ignore */ }
  return Date.now();
}

function saveState() {
  try {
    // 原子写入：先写临时文件再重命名，避免写一半导致存储损坏
    const tmp = STORE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmp, STORE_FILE);
  } catch (e) {
    console.error('保存失败', e);
  }
}

let state = loadState();

// ---------- 上传与参考图 ----------
const MAX_UPLOAD_PHOTOS = 8;   // 一次最多收几张照片（与 store 的 customImages 上限一致）
const GEN_MAX_REFS = 4;        // 模型单次请求最多带几张参考图
let refCursor = 0;             // 参考图窗口轮换游标

// ---------- 自定义形象的帧清单 ----------
// 面板要能一眼看出「哪一帧画坏了」：给每帧一个名字 + 缩略图 + 重做入口。
const FRAME_LABELS = Object.assign(
  { idle: '站立', walk: '行走' },
  ACTION_LABELS,
  { run: '奔跑' }
);
const REDO_POSES = new Set(['idle', 'walk', ...ACTION_KEYS, 'run']);

// 当前某一帧的文件路径（run 表示整组奔跑序列）
function frameFileOf(key) {
  if (key === 'idle') return state.customGenIdle || null;
  if (key === 'walk') return state.customGenWalk || null;
  if (key === 'run') return (state.customGenRunSeq || []).filter(Boolean)[0] || null;
  const actions = state.customGenActions || {};
  return actions[key] || null;
}

// 摘掉某一帧的引用（文件另行删除）
function forgetFrame(key) {
  if (key === 'idle') state.customGenIdle = null;
  else if (key === 'walk') state.customGenWalk = null;
  else if (key === 'run') state.customGenRunSeq = [];
  else state.customGenActions = Object.assign({}, state.customGenActions || {}, { [key]: null });
}

// 自定义形象有哪些帧（面板据此渲染画廊）
function customFrameList() {
  const out = [];
  const add = (key, has) => out.push({ key, label: FRAME_LABELS[key] || key, has: !!has });
  add('idle', state.customGenIdle && fs.existsSync(state.customGenIdle));
  add('walk', state.customGenWalk && fs.existsSync(state.customGenWalk));
  ACTION_KEYS.forEach((k) => {
    const p = state.customGenActions && state.customGenActions[k];
    add(k, p && fs.existsSync(p));
  });
  const seq = (state.customGenRunSeq || []).filter((p) => p && fs.existsSync(p));
  add('run', seq.length > 0);
  return out;
}

// ---------- 自定义图片 ----------
const BUNDLED_IDLE = path.join(__dirname, 'assets', 'cat-3d-idle.png');
const BUNDLED_WALK = path.join(__dirname, 'assets', 'cat-3d-walk.png');
const BUNDLED_SIT = path.join(__dirname, 'assets', 'cat-3d-sit.png');
const BUNDLED_WALK2 = path.join(__dirname, 'assets', 'cat-3d-walk2.png');
const BUNDLED_HAPPY = path.join(__dirname, 'assets', 'cat-3d-happy.png');
// 动作首帧：和 cat-3d-idle 同一套插画（同一只猫），别再混旧的 3D 渲染风格
const BUNDLED_ACTIONS = {
  roll:  path.join(__dirname, 'assets', 'act-bl01.png'),
  groom: path.join(__dirname, 'assets', 'act-gr01.png'),
  eat:   path.join(__dirname, 'assets', 'act-ea01.png'),
  sleep: path.join(__dirname, 'assets', 'act-sit-down.png'),
  drink: path.join(__dirname, 'assets', 'act-dr01.png')
};

const dataUrlCache = new Map(); // key: path|mtime|size -> dataURL
function fileToDataUrl(p) {
  if (!p || !fs.existsSync(p)) return null;
  try {
    const st = fs.statSync(p);
    const key = `${p}|${st.mtimeMs}|${st.size}`;
    if (dataUrlCache.has(key)) return dataUrlCache.get(key);
    if (dataUrlCache.size > 40) dataUrlCache.clear();
    const ext = path.extname(p).toLowerCase().replace('.', '');
    const mime = ext === 'png' ? 'image/png'
      : ext === 'gif' ? 'image/gif'
      : ext === 'webp' ? 'image/webp'
      : 'image/jpeg';
    const url = `data:${mime};base64,${fs.readFileSync(p).toString('base64')}`;
    dataUrlCache.set(key, url);
    return url;
  } catch (e) {
    return null;
  }
}

// customImagePath 供面板预览用：优先生成帧，其次原图，再退内置
function customImagePath() {
  if (state.customGenIdle && fs.existsSync(state.customGenIdle)) return state.customGenIdle;
  if (state.customImage && fs.existsSync(state.customImage)) return state.customImage;
  if (fs.existsSync(BUNDLED_IDLE)) return BUNDLED_IDLE;
  return null;
}

function customImageDataUrl() {
  const p = customImagePath();
  if (!p) return null;
  // 预览大图（≥1.5MB 的原图）先缩到 480 宽，避免把几 MB base64 推给渲染层
  try {
    const st = fs.statSync(p);
    if (st.size > 1536 * 1024) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) {
        const { width } = img.getSize();
        if (width > 480) return previewCache(p, img);
      }
    }
  } catch (e) { /* 走原样 */ }
  return fileToDataUrl(p);
}

// 预览缩略缓存（与 fileToDataUrl 同样的 mtime|size 键）
const previewMap = new Map();
function previewCache(p, img) {
  try {
    const st = fs.statSync(p);
    const key = `${p}|${st.mtimeMs}|${st.size}`;
    if (previewMap.has(key)) return previewMap.get(key);
    if (previewMap.size > 40) previewMap.clear();
    const url = img.resize({ width: 480 }).toDataURL();
    previewMap.set(key, url);
    return url;
  } catch (e) {
    return fileToDataUrl(p);
  }
}

// 奔跑序列（用户生成帧）：至少 4 帧才凑得出交替的步态，缺帧按顺序跳过
function customRunSeq() {
  const frames = (state.customGenRunSeq || [])
    .filter((p) => p && fs.existsSync(p))
    .map(fileToDataUrl)
    .filter(Boolean);
  return frames.length >= 4 ? { frames, frameMs: RUN_FRAME_MS } : null;
}

// 自定义猫的走路：有 8 帧步态时直接用这组四腿交替帧放慢播放（单张走路图平移看着像在滑），
// 帧是横向画布，wide 让渲染层按跑步帧的展示框排版；硬切（fadeMs 0），淡化会把腿糊成重影
const CUSTOM_WALK_FRAME_MS = 125;
function customWalkSeq(runSeq) {
  if (!runSeq || !runSeq.frames || runSeq.frames.length < 4) return null;
  return { frames: runSeq.frames, frameMs: CUSTOM_WALK_FRAME_MS, fadeMs: 0, wide: true };
}

// 返回帧集合：{ idle, idleAlt, walk, walkAlt, happy, actions:{..., sleepAlt} }
// 内置 3D 猫返回多帧组（呼吸/迈步/睡姿成对，供丝滑循环）；用户自定义图返回单帧（成对帧退化为同一张）
function customFrames() {
  if (state.customGenIdle && fs.existsSync(state.customGenIdle)) {
    const idle = fileToDataUrl(state.customGenIdle);
    const walk = (state.customGenWalk && fs.existsSync(state.customGenWalk)) ? fileToDataUrl(state.customGenWalk) : idle;
    const actions = {};
    if (state.customGenActions) {
      Object.keys(state.customGenActions).forEach((k) => {
        const p = state.customGenActions[k];
        if (p && fs.existsSync(p)) { const u = fileToDataUrl(p); if (u) actions[k] = u; }
      });
    }
    const runSeq = customRunSeq();
    return { idle, idleAlt: idle, walk, walkAlt: walk, happy: idle, actions, meta: ACTION_META, sequences: {}, walkSeq: customWalkSeq(runSeq), runSeq, behaviorSeq: {}, poses: {}, generated: true };
  }
  if (state.customImage && fs.existsSync(state.customImage)) {
    const u = fileToDataUrl(state.customImage);
    return { idle: u, idleAlt: u, walk: u, walkAlt: u, happy: u, actions: {}, meta: ACTION_META, sequences: {}, walkSeq: null, runSeq: null, behaviorSeq: {}, poses: {}, generated: false };
  }
  const actions = {};
  Object.keys(BUNDLED_ACTIONS).forEach((k) => {
    const u = fileToDataUrl(BUNDLED_ACTIONS[k]);
    if (u) actions[k] = u;
  });
  const idle = fileToDataUrl(BUNDLED_IDLE);
  const walk = fileToDataUrl(BUNDLED_WALK) || idle;
  const seq = buildBundledSequences((name) => fileToDataUrl(path.join(__dirname, 'assets', name)));
  return {
    idle,
    idleAlt: fileToDataUrl(BUNDLED_SIT) || idle,
    walk,
    walkAlt: fileToDataUrl(BUNDLED_WALK2) || walk,
    happy: fileToDataUrl(BUNDLED_HAPPY) || idle,
    idleEar: fileToDataUrl(path.join(__dirname, 'assets', earName('cat-3d-idle.png'))) || null,
    actions,
    meta: ACTION_META,
    sequences: seq.actions,
    walkSeq: seq.walk,
    behaviorSeq: seq.behaviors, // 小生活行为的真帧序列
    poses: seq.poses,           // 巡视/逗猫的单帧姿态
    napBreath: seq.napBreath,   // 睡姿呼吸两帧
    runSeq: seq.run,         // 内置猫的 8 帧跑步序列；素材不全时为 null，渲染层用走路帧兜底
    generated: true          // 内置猫是 3D 素材，不是用户原图：别套 raw-photo 的白边卡片样式
  };
}

// ---------- 后台生成 3D 形象 ----------
// 提示词见 lib/prompts.js（站立/行走/动作/骨骼部件/8 帧奔跑序列）

// 'run-3' → 2（序列下标）；非奔跑键返回 -1
function runIndexOfKey(key) {
  const m = /^run-(\d+)$/.exec(String(key || ''));
  if (!m) return -1;
  const i = Number(m[1]) - 1;
  return i >= 0 && i < RUN_FRAMES ? i : -1;
}

function genConfigPath() {
  return path.join(app.getPath('userData'), 'generation.config.json');
}

function writeGenConfigFile(cfg) {
  const file = genConfigPath();
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2), { encoding: 'utf-8', mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch (e) { /* ignore */ }
  return file;
}

function loadGenConfig() {
  // 优先读取用户数据目录（打包版可用），其次项目目录（开发版）
  const candidates = [
    path.join(app.getPath('userData'), 'generation.config.json'),
    path.join(__dirname, 'generation.config.json')
  ];
  for (const p of candidates) {
    try {
      const cfg = JSON.parse(fs.readFileSync(p, 'utf-8'));
      if (cfg && (cfg.inhouse || cfg.qianfan || cfg.skillScript)) return cfg;
    } catch (e) { /* try next */ }
  }
  return null;
}

function genAvailable() {
  const cfg = loadGenConfig();
  if (!cfg) return false;
  if (cfg.provider === 'inhouse') return !!(cfg.inhouse && cfg.inhouse.apiUrl);
  if (cfg.provider === 'qianfan') return !!(cfg.qianfan && cfg.qianfan.apiUrl && cfg.qianfan.apiKey);
  // 旧版兼容：skill 脚本
  return !!(cfg.skillScript && fs.existsSync(cfg.skillScript));
}

// 通用 HTTPS JSON POST
function httpsJson(url, headers, payload) {
  return new Promise((resolve, reject) => {
    const { request } = require('https');
    const body = JSON.stringify(payload);
    const req = request(url, {
      method: 'POST',
      headers: Object.assign({ 'Content-Type': 'application/json' }, headers)
    }, (res) => {
      let data = '';
      let size = 0;
      res.on('data', (d) => {
        size += d.length;
        if (size > 20 * 1024 * 1024) {
          req.destroy(new Error('response_too_large'));
          return;
        }
        data += d;
      });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
        else reject(new Error('HTTP ' + res.statusCode));   // 不回显上游响应体，避免敏感信息进日志/提示
      });
    });
    req.on('error', reject);
    req.setTimeout(180000, () => req.destroy(new Error('timeout')));
    req.write(body);
    req.end();
  });
}

function mimeOf(p) {
  const ext = path.extname(p).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/jpeg';
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

// 调用图像生成服务，把 srcPath 按给定提示词转成一帧。
// 返回 { ok:true, path } 或 { ok:false, error }；瞬时错误最多额外重试 2 次（退避）。
async function genAvatarFrame(srcPath, poseName, prompt, refs) {
  const cfg = loadGenConfig();
  if (!cfg) return { ok: false, error: 'unavailable' };

  const attemptOnce = async () => {
    let resp;
    const requireHttps = (u) => /^https:\/\//i.test(String(u || ''));
    if (cfg.inhouse && cfg.inhouse.apiUrl && !requireHttps(cfg.inhouse.apiUrl) && cfg.provider === 'inhouse') {
      return { ok: false, error: 'insecure_url' };
    }
    if (cfg.qianfan && cfg.qianfan.apiUrl && !requireHttps(cfg.qianfan.apiUrl) && cfg.provider === 'qianfan') {
      return { ok: false, error: 'insecure_url' };
    }
    if (cfg.provider === 'inhouse' && cfg.inhouse && cfg.inhouse.apiUrl) {
      const list = (Array.isArray(refs) && refs.length ? refs : [srcPath]).slice(0, 4);
      const parts = list.map((p) => ({
        inline_data: { mime_type: mimeOf(p), data: fs.readFileSync(p).toString('base64') }
      }));
      parts.push({ text: (list.length > 1 ? 'Use these reference photos of the SAME cat to keep identity consistent. ' : '') + prompt });
      resp = await httpsJson(cfg.inhouse.apiUrl, { 'login-name': cfg.inhouse.loginName || '' }, {
        contents: [{ role: 'USER', parts }],
        resolution: '2K',
        aspectRatio: '1:1'
      });
    } else if (cfg.provider === 'qianfan' && cfg.qianfan && cfg.qianfan.apiUrl && cfg.qianfan.apiKey) {
      const b64 = fs.readFileSync(srcPath).toString('base64');
      const dataUri = `data:${mimeOf(srcPath)};base64,${b64}`;
      resp = await httpsJson(cfg.qianfan.apiUrl, { 'Authorization': 'Bearer ' + cfg.qianfan.apiKey }, {
        model: cfg.qianfan.model || 'ernie-image-turbo',
        prompt: `${dataUri}\n${prompt}`,
        n: 1,
        size: cfg.qianfan.size || '1024x1024'
      });
    } else if (cfg.skillScript && fs.existsSync(cfg.skillScript)) {
      return genViaScript(cfg, srcPath, poseName, prompt);
    } else {
      return { ok: false, error: 'unavailable' };
    }
    const parsed = extractImageBase64(resp);
    if (parsed.error) return { ok: false, error: parsed.error };
    const buf = Buffer.from(parsed.b64, 'base64');
    const valid = validateImageBuffer(buf);
    if (!valid.ok) return { ok: false, error: valid.error };
    const outPath = path.join(app.getPath('userData'), `pet-gen-${poseName}-${Date.now()}${valid.ext}`);
    fs.writeFileSync(outPath, buf);
    const isRun = runIndexOfKey(poseName) >= 0;
    // 奔跑帧是水平姿态，与站立帧比高宽比必然“失衡”，不能套站立帧的比例门；
    // 也不能逐帧按高度归一化（伸展帧越扁会被放得越大），统一在整组归一化里处理。
    const q = checkFrameQuality(outPath, (poseName === 'idle' || isRun) ? null : poseRefBox);
    if (!q.ok) {
      try { fs.rmSync(outPath, { force: true }); } catch (e) { /* ignore */ }
      return { ok: false, error: 'quality_' + (q.reason || 'rejected') };
    }
    if (poseName === 'idle' && q.bbox) poseRefBox = { w: q.bbox.w, h: q.bbox.h };
    keyFrameIfOpaque(outPath);
    if (!isRun) normalizePoseFrame(outPath);
    return { ok: true, path: outPath };
  };

  let lastError = 'unknown';
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await attemptOnce();
    } catch (e) {
      lastError = classifyGenError(e);
      if (!/transient|unknown/.test(lastError) || attempt === 2) {
        return { ok: false, error: lastError };
      }
      await sleepMs(attempt === 0 ? 1000 : 3000);
    }
  }
  return { ok: false, error: lastError };
}

// 旧版 skill 脚本通道：整体超时 + 有界输出缓存
function genViaScript(cfg, srcPath, poseName, prompt) {
  return new Promise((resolve) => {
    if (!cfg.skillScript || !/\.sh$/.test(cfg.skillScript)) return resolve({ ok: false, error: 'bad_request' });
    const out = `pet-gen-${poseName}-${Date.now()}.png`;
    const env = Object.assign({}, process.env, {
      INHOUSE_USERNAME_ENCRYPTED: cfg.inhouseUsernameEncrypted || process.env.INHOUSE_USERNAME_ENCRYPTED || ''
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (res) => { if (!settled) { settled = true; clearTimeout(timer); resolve(res); } };
    const child = spawn('bash', [cfg.skillScript, '--prompt', prompt, '--input', srcPath, '--output', out, '--aspect-ratio', '1:1', '--resolution', '2K'],
      { cwd: app.getPath('userData'), env });
    genChildren.add(child);
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* already gone */ }
      finish({ ok: false, error: 'timeout' });
    }, 5 * 60 * 1000);
    child.stdout.on('data', (d) => { if (stdout.length < 100 * 1024) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (stderr.length < 100 * 1024) stderr += d.toString(); });
    child.on('close', (code) => {
      genChildren.delete(child);
      const line = stdout.trim().split('\n').filter(Boolean).pop();
      if (code === 0 && line && fs.existsSync(line)) finish({ ok: true, path: line });
      else finish({ ok: false, error: code === 0 ? 'bad_response' : 'transient' });
    });
    child.on('error', () => finish({ ok: false, error: 'transient' }));
  });
}

// 生成帧质量闸门：空/过小/碎裂/与站立帧比例失衡 → 丢弃
function checkFrameQuality(file, ref) {
  try {
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return { ok: false, reason: 'unreadable' };
    const { width, height } = img.getSize();
    return analyzeFrame(img.getBitmap(), width, height, { ref: ref || null });
  } catch (e) {
    return { ok: false, reason: 'unreadable' };
  }
}

// 不带透明通道的浅色底帧：从边缘泛洪抠掉背景，返回是否改写了文件
function keyFrameIfOpaque(file) {
  if (!/\.png$/i.test(String(file || ""))) return false;
  try {
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return false;
    const { width, height } = img.getSize();
    const bmp = Buffer.from(img.getBitmap());
    if (!needsKeying(bmp, width, height)) return false;
    if (keyOutBackground(bmp, width, height) < width * height * 0.05) return false;
    const out = nativeImage.createFromBitmap(bmp, { width, height });
    fs.writeFileSync(file, out.toPNG());
    return true;
  } catch (e) { return false; }
}

// 姿势帧归一化：裁剪透明边、统一高度，减少序列播放时的忽大忽小
function normalizePoseFrame(file, targetH = 340) {
  try {
    const img = nativeImage.createFromPath(file);
    if (img.isEmpty()) return;
    const { width, height } = img.getSize();
    const bmp = img.getBitmap();
    const box = alphaBBox(bmp, width, height);
    if (!box) return;
    // 已经是「贴边裁好 + 目标高度」的帧：直接跳过，避免每次重试都重新编码一遍。
    // 容 2px：缩放后边缘抗锯齿会留下 alpha≤阈值 的一列，严格比较会导致每次都裁掉 1px（慢性腐蚀）
    const tight = box.x <= 2 && box.y <= 2
      && (width - (box.x + box.w)) <= 2 && (height - (box.y + box.h)) <= 2;
    if (tight && Math.abs(height - targetH) <= 2) return;
    const scale = heightScale(box.h, targetH);
    const cropped = img.crop({ x: box.x, y: box.y, width: box.w, height: box.h });
    const outH = Math.max(1, Math.round(box.h * scale));
    const resized = cropped.resize({ height: outH, quality: 'best' });
    fs.writeFileSync(file, resized.toPNG());
  } catch (e) { /* 归一化失败不影响生成 */ }
}

// 奔跑序列整组归一化：所有帧共享一个缩放系数，按质心横向对齐、脚底对齐同一基线，
// 落到同一张贴合猫实际范围的画布（画布统一才不会帧间忽大忽小/上下跳；贴合才够大）。
// 目标高度 230 → 画布约 410px 宽，正好等于渲染层 200 CSS px 展示框在 2x 屏上的物理像素，
// 不会二次放大糊掉；源帧比目标小时只重排不放大（见 seqCanvas）。
const RUN_TARGET_H = 230;
const RUN_CANVAS_MAX_W = 520;
function normalizeRunSequence() {
  const paths = (state.customGenRunSeq || []).filter((p) => p && fs.existsSync(p));
  if (paths.length < 2) return 0;
  const imgs = [];
  const stats = [];
  for (const p of paths) {
    try {
      const img = nativeImage.createFromPath(p);
      if (img.isEmpty()) return 0;
      const { width, height } = img.getSize();
      const st = alphaStats(img.getBitmap(), width, height);
      if (!st) return 0;
      imgs.push(img);
      stats.push(st);
    } catch (e) { return 0; }
  }
  const canvas = seqCanvas(stats, RUN_TARGET_H, 6, RUN_CANVAS_MAX_W);
  const plan = canvas && seqPlacements(stats, canvas.w, canvas.h, RUN_TARGET_H);
  if (!plan) return 0;
  // 已经是目标摆放（画布与落位都对得上）就不再重编码一遍
  const placed = plan.items.every((it, i) => {
    const sz = imgs[i].getSize();
    return sz.width === plan.canvas.w && sz.height === plan.canvas.h
      && Math.abs(stats[i].w - it.w) <= 1 && Math.abs(stats[i].h - it.h) <= 1
      && Math.abs(stats[i].x - it.dx) <= 1 && Math.abs(stats[i].y - it.dy) <= 1;
  });
  let done = 0;
  if (!placed) for (let i = 0; i < imgs.length; i++) {
    const it = plan.items[i];
    try {
      const cropped = imgs[i].crop({ x: stats[i].x, y: stats[i].y, width: stats[i].w, height: stats[i].h });
      const scaled = cropped.resize({ width: it.w, height: it.h, quality: 'best' });
      const sz = scaled.getSize();
      const sb = scaled.getBitmap();
      const dest = Buffer.alloc(plan.canvas.w * plan.canvas.h * 4);   // 全透明画布
      const dx = Math.max(0, Math.min(plan.canvas.w - sz.width, it.dx));
      const dy = Math.max(0, Math.min(plan.canvas.h - sz.height, plan.baseline - sz.height));
      const cols = Math.min(sz.width, plan.canvas.w - dx);
      for (let y = 0; y < sz.height; y++) {
        sb.copy(dest, ((dy + y) * plan.canvas.w + dx) * 4, y * sz.width * 4, (y * sz.width + cols) * 4);
      }
      const out = nativeImage.createFromBitmap(dest, { width: plan.canvas.w, height: plan.canvas.h });
      fs.writeFileSync(paths[i], out.toPNG());
      done++;
    } catch (e) { /* 单帧失败不影响其余帧 */ }
  }
  // 重排播放顺序：按归一化后的实测体长排成「收拢↔伸展」交替，不依赖提示词标号
  if (placed || done === paths.length) {
    const lens = plan.items.map((it) => it.w);
    const order = orderRunCycle(lens);
    // 只在「节奏」真变了时才写：体长相同的帧互换位置没有意义，否则每次重试都要重写一遍顺序
    const changed = order.length === paths.length && order.some((idx, k) => lens[idx] !== lens[k]);
    if (changed) {
      state.customGenRunSeq = order.map((i) => paths[i]);
      saveState();
      done++;
    }
  }
  return done;
}

// 已有姿势帧重做归一化（纯本地计算）：早期版本的缩放下限把 2K 源图留在 ~600px，
// 帧在界面上的大小只看长宽比，所以缩到 340px 高不改观感，但 dataURL 体积能降一半以上
function renormalizePoseFrames() {
  const files = [state.customGenIdle, state.customGenWalk]
    .concat(Object.values(state.customGenActions || {}))
    .filter((p) => p && fs.existsSync(p));
  let done = 0;
  for (const f of files) {
    try {
      const before = fs.statSync(f).size;
      normalizePoseFrame(f);
      if (fs.statSync(f).size !== before) done++;
    } catch (e) { /* 单帧失败不影响其余 */ }
  }
  return done;
}

// ---------- 生成任务：隔离、并发、重试、取消、可查询 ----------
let genJob = null;
let genSeq = 0;
let poseRefBox = null;

const GEN_REST = [
  { key: 'walk',  prompt: GEN_WALK_PROMPT,          label: '行走' },
  { key: 'roll',  prompt: GEN_ACTION_PROMPTS.roll,  label: '打滚' },
  { key: 'groom', prompt: GEN_ACTION_PROMPTS.groom, label: '舔毛' },
  { key: 'eat',   prompt: GEN_ACTION_PROMPTS.eat,   label: '吃饭' },
  // 喂水是核心互动，自定义形象也要有低头喝水的画面（缺这帧时喂水只有气泡没动作）
  { key: 'drink', prompt: GEN_ACTION_PROMPTS.drink, label: '喝水' },
  // 面板「伸懒腰」按钮对所有形态都在，自定义形象缺这帧时点了没反应
  { key: 'stretch', prompt: GEN_ACTION_PROMPTS.stretch, label: '伸懒腰' },
  { key: 'sleep', prompt: GEN_ACTION_PROMPTS.sleep, label: '睡觉' }
].concat(GEN_RUN_TASKS);

// 某姿势帧是否已就绪（startGenJob 与 retryMissingFrames 共用判定，避免两处漂移）
function hasFrameFor(key) {
  if (key === 'idle') return !!(state.customGenIdle && fs.existsSync(state.customGenIdle));
  if (key === 'walk') return !!(state.customGenWalk && fs.existsSync(state.customGenWalk));
  const ri = runIndexOfKey(key);
  if (ri >= 0) {
    const p = (state.customGenRunSeq || [])[ri];
    return !!(p && fs.existsSync(p));
  }
  const ap = state.customGenActions && state.customGenActions[key];
  return !!(ap && fs.existsSync(ap));
}

function jobSnapshot(job) {
  if (!job) return null;
  return {
    jobId: job.jobId, sourceId: job.sourceId, status: job.status,
    total: job.total, succeeded: job.succeeded, failed: job.failed,
    activePose: job.activePose, errorCode: job.errorCode,
    startedAt: job.startedAt, updatedAt: job.updatedAt
  };
}

function sendGenStatus(job) {
  const snap = jobSnapshot(job);
  if (!snap) return;
  const map = { running: 'generating', completed: 'completed', partial: 'partial', failed: 'failed', cancelled: 'cancelled', unavailable: 'unavailable' };
  if (panelWin) panelWin.webContents.send('gen-status', Object.assign({ state: map[snap.status] || snap.status, done: snap.succeeded + snap.failed, label: snap.activePose }, snap));
}

function persistGenJob() {
  state.genJob = jobSnapshot(genJob);
  saveState();
}

function applyFrameToState(key, filePath) {
  if (key === 'idle') state.customGenIdle = filePath;
  else if (key === 'walk') state.customGenWalk = filePath;
  else if (runIndexOfKey(key) >= 0) {
    const seq = (Array.isArray(state.customGenRunSeq) ? state.customGenRunSeq : []).slice(0, RUN_FRAMES);
    while (seq.length < RUN_FRAMES) seq.push(null);
    seq[runIndexOfKey(key)] = filePath;
    state.customGenRunSeq = seq;
  }
  else state.customGenActions = Object.assign({}, state.customGenActions || {}, { [key]: filePath });
  saveState();
  broadcastCustomImage();
}

let genRunner = null;

function cancelGenJob() {
  if (genRunner && genRunner.job.status === 'running') genRunner.cancel();
}

function makeEmptySnapshot(jobId, sourceId, status, total, errorCode) {
  const now = Date.now();
  return {
    jobId, sourceId, status, total, succeeded: 0, failed: 0,
    activePose: null, errorCode: errorCode || null, startedAt: now, updatedAt: now
  };
}

// 启动生成任务。only 指定本次要补的姿势（重试失败项用）
function startGenJob(sourcePath, sourceId, only, refs) {
  const want = (k) => !only || only.includes(k);
  // 奔跑序列是一个整体：整组归一化依赖「同一次生成」的统一比例，
  // 新旧帧混用会出现帧间忽大忽小，所以缺任何一帧就整组重做。
  const runSeqComplete = RUN_KEYS.every((k) => hasFrameFor(k));
  const has = (k) => {
    if (runIndexOfKey(k) >= 0) return runSeqComplete;
    return hasFrameFor(k);
  };
  const tasks = [];
  if (want('idle') && !has('idle')) tasks.push({ key: 'idle', prompt: GEN_IDLE_PROMPT, label: '站立', priority: true });
  GEN_REST.forEach((t) => { if (want(t.key) && !has(t.key)) tasks.push(t); });

  const jobId = `gen-${Date.now()}-${++genSeq}`;
  const sid = sourceId || jobId;

  if (!genAvailable()) {
    genJob = makeEmptySnapshot(jobId, sid, 'unavailable', tasks.length, 'unavailable');
    persistGenJob();
    sendGenStatus(genJob);
    petSay('未配置生成服务，当前使用原图（可在 generation.config.json 配置）', 'normal', true);
    return jobSnapshot(genJob);
  }
  if (!tasks.length) {
    genJob = makeEmptySnapshot(jobId, sid, 'completed', 0);
    persistGenJob();
    sendGenStatus(genJob);
    return jobSnapshot(genJob);
  }

  let runner;
  runner = createGenJob({
    jobId,
    sourceId: sid,
    tasks,
    // 跑步帧额外带上站立帧做参考（站立帧 priority 先生成），锁住同一只猫的配色与比例
    genFrame: (t) => {
      const base = refs || state.customImages;
      let list = base;
      if (t.useIdleRef && state.customGenIdle && fs.existsSync(state.customGenIdle)) {
        list = [sourcePath, state.customGenIdle];
      } else if (base.length > GEN_MAX_REFS) {
        // 模型单次最多吃 4 张参考图：按窗口轮换，让每张上传的照片都进过生成，
        // 而不是只有前 4 张起作用、其余白存。
        const span = base.length - GEN_MAX_REFS + 1;
        const start = refCursor % span;
        list = base.slice(start, start + GEN_MAX_REFS);
        refCursor++;
      }
      return genAvatarFrame(sourcePath, t.key, t.prompt, list);
    },
    // 截止时间随任务数放大：一次要补 8 帧跑步序列时，固定 10 分钟会把后面的帧全判成超时
    deadlineMs: Math.max(10 * 60 * 1000, tasks.length * 70 * 1000),
    applyFrame: (key, filePath) => {
      if (genJob !== runner.job) return;   // 旧任务不得写状态
      applyFrameToState(key, filePath);
    },
    onUpdate: (snap) => {
      if (genJob !== runner.job) return;   // 过期任务不广播
      state.genJob = snap;
      saveState();
      sendGenStatus(snap);
    },
    isCurrent: () => genJob === runner.job
  });

  poseRefBox = null;
  genRunner = runner;
  genJob = runner.job;
  // 整组重做奔跑序列前清空旧槽位：regenerate 期间先退回走路帧，也避免新旧比例混播。
  // 旧序列先留底：新的一组没有 8 帧全部成功（失败/取消/中断）时要还原，否则猫从此只剩一张图平移
  const prevRunSeq = (state.customGenRunSeq || []).slice();
  const redoRun = tasks.some((t) => runIndexOfKey(t.key) >= 0);
  if (redoRun && prevRunSeq.some(Boolean)) {
    state.customGenRunSeq = [];
    saveState();
    broadcastCustomImage();
  }
  persistGenJob();
  sendGenStatus(runner.snapshot());
  petSay(`正在生成 ${tasks.length} 个素材（姿势 + 骨骼部件），稍等~`, 'happy');

  runner.run().then((snap) => {
    if (genJob !== runner.job) return;
    if (redoRun && shouldRestoreRunSeq(state.customGenRunSeq, prevRunSeq, (f) => fs.existsSync(f))) {
      state.customGenRunSeq = prevRunSeq;
      saveState();
      dataUrlCache.clear();
      broadcastCustomImage();
    }
    // 跑步序列整组归一化后再刷新渲染层，避免帧间忽大忽小
    if (normalizeRunSequence() > 0) { dataUrlCache.clear(); broadcastCustomImage(); }
    if (snap.status === 'completed') petSay('全部姿势生成完成，喜欢吗~', 'happy');
    else if (snap.status === 'partial') petSay(`生成了 ${snap.succeeded}/${snap.total} 个素材，失败的可以重试~`, 'normal');
    else if (snap.status === 'cancelled') petSay('生成已取消，继续用现在的形象~', 'normal');
    else petSay('3D 生成没成功，已保留原图和已完成帧；检查生成配置后可重试失败项', 'normal', true);
    cleanupOldGenFiles();
  });

  return runner.snapshot();
}

// 只清理应用自己产生且当前未引用的生成文件；不删除用户原始照片
// 骨骼模式已下线：老版本生成的 pet-rig-*.png 再没人引用，启动时清掉，别一直占着硬盘
function removeLegacyRigParts() {
  try {
    const dir = app.getPath('userData');
    for (const f of fs.readdirSync(dir)) {
      if (!/^pet-rig-.*\.png$/.test(f)) continue;
      try { fs.rmSync(path.join(dir, f), { force: true }); } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
}

function cleanupOldGenFiles() {
  try {
    const keep = new Set(
      [state.customImage, state.customGenIdle, state.customGenWalk]
        .concat(Object.values(state.customGenActions || {}))
        .concat(state.customGenRunSeq || [])
        .filter(Boolean)
    );
    const dir = app.getPath('userData');
    const files = fs.readdirSync(dir);
    const keepSourcePrefix = path.basename(state.customImage || '');
    for (const f of files) {
      const isOwnFrame = /^pet-gen-.*\.(png|jpg)$/.test(f);
      const isOldSource = /^pet-custom-.*\.(png|jpg|jpeg|gif|webp)$/.test(f) && f !== keepSourcePrefix;
      // 骨骼模式已下线：旧的骨骼部件文件没人再引用，直接清掉别占地方
      const isOldRigPart = /^pet-rig-.*\.png$/.test(f);
      if (!isOwnFrame && !isOldSource && !isOldRigPart) continue;
      const full = path.join(dir, f);
      if (keep.has(full)) continue;
      try { fs.unlinkSync(full); } catch (e) { /* ignore */ }
    }
  } catch (e) { /* ignore */ }
}

function broadcastCustomImage() {
  if (petWin) petWin.webContents.send('custom-image-changed', customImageDataUrl());
  if (panelWin) panelWin.webContents.send('state-updated', publicState());
}

function broadcastFeedState() {
  const f = state.feed || {};
  if (petWin) petWin.webContents.send('feed-state', { water: !!f.waterRequest, meal: !!f.mealRequest });
  if (panelWin) panelWin.webContents.send('state-updated', publicState());
}


// ---------- 窗口 ----------
let petWin = null;
let panelWin = null;
let tray = null;

// 安全加固：禁止导航到外部地址、禁止新开窗口、注入 CSP
function hardenWebContents(win) {
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
  wc.session.webRequest.onHeadersReceived((details, cb) => {
    cb({
      responseHeaders: Object.assign({}, details.responseHeaders, {
        'Content-Security-Policy': ["default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; script-src 'self'"]
      })
    });
  });
}

// 输入校验工具
function safeTitle(s) {
  return String(s == null ? '' : s).slice(0, 120).trim();
}
function safeTs(ts) {
  const n = Number(ts);
  return Number.isFinite(n) ? n : 0;
}

function createPetWindow() {
  const { width, height } = screen.getPrimaryDisplay().workAreaSize;
  const winW = 220;
  const winH = 260;
  const defPos = { x: width - winW - 20, y: height - winH - 20 };
  const pos = isInsideAnyDisplay(state.petPos, winW, winH, screen.getAllDisplays())
    ? state.petPos
    : defPos;
  petWin = new BrowserWindow({
    width: winW,
    height: winH,
    x: pos.x,
    y: pos.y,
    frame: false,
    transparent: true,
    resizable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  petWin.setAlwaysOnTop(true, 'screen-saver');
  hardenWebContents(petWin);
  petWin.loadFile(path.join(__dirname, 'renderer', 'pet.html'));
  // 点击穿透由渲染进程根据鼠标是否悬停在宠物上动态控制
}

function createPanelWindow() {
  panelWin = new BrowserWindow({
    width: 480,
    height: 680,
    minWidth: 420,
    minHeight: 560,
    title: '喵了么 · 控制台',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  hardenWebContents(panelWin);
  panelWin.loadFile(path.join(__dirname, 'renderer', 'panel.html'));
  panelWin.on('close', (e) => {
    // 关闭时隐藏而非退出
    if (!app.isQuitting) {
      e.preventDefault();
      panelWin.hide();
    }
  });
}

function openPanel() {
  if (!panelWin) createPanelWindow();
  panelWin.show();
  panelWin.focus();
}

// ---------- 托盘 ----------
function buildTray() {
  // 状态栏小猫头图标（含 2x 高清版本）
  let icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray.png'));
  const icon2x = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray@2x.png'));
  if (!icon2x.isEmpty()) icon.addRepresentation({ scaleFactor: 2, buffer: icon2x.toPNG() });
  if (icon.isEmpty()) icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'icon.png'));
  tray = new Tray(icon);
  tray.setToolTip('喵了么 · 桌宠小助手');
  refreshTrayMenu();
  tray.on('click', openPanel);
  tray.on('double-click', openPanel);
}

function refreshTrayMenu() {
  const formLabel = { cat: '🐱 猫', robot: '🤖 机器人', slime: '🟢 史莱姆', custom: '📷 自定义图片' };
  const menu = Menu.buildFromTemplate([
    { label: '打开控制台  (⌘/Ctrl+⇧+P)', click: openPanel },
    { type: 'separator' },
    {
      label: '切换形态',
      submenu: ['custom', 'cat', 'robot', 'slime'].map((f) => ({
        label: formLabel[f],
        type: 'radio',
        checked: state.form === f,
        click: () => setForm(f)
      }))
    },
    { label: '🍅 开始番茄钟', click: () => startPomodoro() },
    { label: '🎬 一键演示（路演）', click: () => startDemoSequence() },
    { label: '💧 喂水', click: () => feedWater() },
    { label: '🍚 喂猫粮', click: () => feedFood() },
    { label: '🐾 来个动作',
      submenu: [
        { label: '打滚露肚皮', click: () => petWin && petWin.webContents.send('pet-say', { action: 'roll' }) },
        { label: '舔毛', click: () => petWin && petWin.webContents.send('pet-say', { action: 'groom' }) },
        { label: '吃猫粮', click: () => petWin && petWin.webContents.send('pet-say', { action: 'eat' }) },
        { label: '躺着睡觉', click: () => petWin && petWin.webContents.send('pet-say', { action: 'sleep' }) },
        { label: '伸个懒腰', click: () => petWin && petWin.webContents.send('pet-say', { action: 'stretch' }) }
      ]
    },
    { label: '💧 喝水打卡', click: () => drinkCheckin() },
    {
      label: '😴 稍后提醒',
      submenu: [10, 20, 30].map((min) => ({
        label: `${min} 分钟`,
        click: () => snoozeAll(min)
      }))
    },
    {
      label: '🌙 免打扰',
      type: 'checkbox',
      checked: !!(state.dnd && state.dnd.enabled),
      click: () => {
        state.dnd.enabled = !state.dnd.enabled;
        saveState();
        refreshTrayMenu();
        if (panelWin) panelWin.webContents.send('state-updated', publicState());
      }
    },
    {
      label: '⌨️ 写代码氛围模式',
      type: 'checkbox',
      checked: !!state.vibe,
      click: () => setVibe(!state.vibe)
    },
    {
      label: state.senseKeys === false ? '👂 感知键盘' : `👂 感知键盘（${KEY_SOURCE_LABEL[vibe.keySource] || '启动中'}）`,
      type: 'checkbox',
      checked: state.senseKeys !== false,
      click: () => setSenseKeys(state.senseKeys === false)
    },
    { type: 'separator' },
    { label: '退出', click: () => { app.isQuitting = true; app.quit(); } }
  ]);
  tray.setContextMenu(menu);
}

// ---------- 桌宠交互 ----------
function setForm(form) {
  state.form = form;
  saveState();
  refreshTrayMenu();
  if (petWin) {
    petWin.webContents.send('form-changed', form);
    if (form === 'custom') petWin.webContents.send('custom-image-changed', customImageDataUrl());
  }
  if (panelWin) panelWin.webContents.send('state-updated', publicState());
}

function petSay(text, mood = 'normal', force = false) {
  // 安静模式：自动气泡静默，用户主动操作仍可反馈
  if (state.quiet && !force) return;
  if (petWin) petWin.webContents.send('pet-say', { text, mood });
}

// 是否处于免打扰时段（纯逻辑在 lib/schedule.js，已单测）
function inDnd() {
  return inDndWindow(state.dnd, Date.now());
}

function notify(title, body) {
  if (inDnd()) return;             // 免打扰时段静默（安静模式不吞系统通知）
  if (Notification.isSupported()) {
    const n = new Notification({ title, body });
    n.on('click', () => openPanel());
    n.show();
  }
}

// ---------- 调度器：检查各类提醒 ----------
function checkReminders() {
  const now = Date.now();

  // 喝水提醒 → 猫咪撒娇：主人该喂水啦（喂水后重置周期）
  if (state.water.enabled) {
    const intervalMs = state.water.intervalMin * 60 * 1000;
    if (!state.water.lastRemindTs) state.water.lastRemindTs = now;
    if (now - state.water.lastRemindTs >= intervalMs && !state.feed.waterRequest) {
      state.feed.waterRequest = true;
      state.feed.waterNagTs = now;
      saveState();
      broadcastFeedState();
      notify('💧 猫咪口渴了', '猫咪想喝水啦，主人也一起喝一杯吧~（点桌宠的喂水按钮）');
      petSay('我口渴了…主人也喝点水吧，喂喂我~', 'alert', true);
    } else if (state.feed.waterRequest && now - state.feed.waterNagTs > 5 * 60 * 1000) {
      // 还没喂？过 5 分钟再撒娇一次
      state.feed.waterNagTs = now;
      saveState();
      petSay('还是好渴呀，主人~', 'alert', true);
    }
  }

  // 饭点提醒 → 到点讨猫粮：午餐/晚餐各自独立（日期+餐次去重），窗口内未喂会再催
  if (state.feed.mealRequest && state.feed.mealRequestDate && state.feed.mealRequestDate !== dateKey(now)) {
    // 跨天后清理残留请求，避免"只撒娇不通知"
    state.feed.mealRequest = false;
    state.feed.mealSlot = null;
    state.feed.mealRequestDate = '';
  }
  const slot = mealSlotAt(now);
  const snoozed = now < (state.feed.mealSnoozeUntil || 0);
  if (slot && !snoozed && !state.feed.mealRequest && mealEligible(state.feed, slot, now, state.feed.mealSnoozeUntil)) {
    state.feed.mealRequest = true;
    state.feed.mealSlot = slot;
    state.feed.mealNagTs = now;
    state.feed.lastMealRequest[slot] = dateKey(now);
    state.feed.mealRequestDate = dateKey(now);
    saveState();
    broadcastFeedState();
    const label = slot === 'lunch' ? '午饭时间到啦' : '晚饭时间到啦';
    notify('🍚 到饭点啦', `${label}~ 记得给猫咪喂猫粮，自己也好好吃饭！`);
    petSay(`${label}！主人先去吃饭，顺便喂我吃猫粮~`, 'happy', true);
  } else if (state.feed.mealRequest && slot && now - state.feed.mealNagTs > 10 * 60 * 1000) {
    state.feed.mealNagTs = now;
    saveState();
    petSay('肚子咕咕叫…还没吃饭吗，主人？', 'alert', true);
  }

  // 久坐提醒
  if (state.sit && state.sit.enabled) {
    const intervalMs = state.sit.intervalMin * 60 * 1000;
    if (!state.sit.lastRemindTs) state.sit.lastRemindTs = now;
    if (now - state.sit.lastRemindTs >= intervalMs) {
      state.sit.lastRemindTs = now;
      saveState();
      notify('🧍 久坐提醒', '已经坐很久啦，起来活动 2 分钟吧！');
      petSay('站起来伸展一下吧~', 'alert', true);
    }
  }

  // 会议提醒：临近/到点各一次；休眠跨窗只补发最有意义的一条（纯逻辑已单测）
  state.meetings.forEach((m) => {
    const notice = meetingNotice(m, now, state.notifiedMeetings);
    if (!notice) return;
    if (notice.markKeys && notice.markKeys.length) {
      notice.markKeys.forEach((k) => { if (!state.notifiedMeetings.includes(k)) state.notifiedMeetings.push(k); });
      saveState();
    }
    if (notice.title) {
      notify(notice.title, notice.body);
      if (notice.pet) petSay(notice.pet, 'alert', true);
    }
  });

  // DDL 提醒：提前 1 天/1 小时/到点；只补发最紧迫一条，避免休眠后补发一串
  state.ddls.forEach((d) => {
    const notice = ddlNotice(d, now, state.notifiedDdls);
    if (!notice) return;
    if (notice.markKeys && notice.markKeys.length) {
      notice.markKeys.forEach((k) => { if (!state.notifiedDdls.includes(k)) state.notifiedDdls.push(k); });
      saveState();
    }
    if (notice.title) {
      notify(notice.title, notice.body);
      if (notice.pet) petSay(notice.pet, 'alert', true);
    }
  });
}

// ---------- 番茄钟 ----------
let pomo = { active: false, phase: 'work', endTs: 0, timer: null };

function persistPomo() {
  state.pomo = pomoSnapshot(pomo);
  saveState();
}

function pomoBroadcast() {
  const remain = Math.max(0, Math.round((pomo.endTs - Date.now()) / 1000));
  // total 给控制台画进度环用：当前这一段本来该有多长
  const total = (pomo.phase === 'break' ? state.pomodoro.breakMin : state.pomodoro.workMin) * 60;
  const payload = { active: pomo.active, phase: pomo.phase, remain, total };
  if (panelWin) panelWin.webContents.send('pomodoro-tick', payload);
}

function startPomodoro() {
  stopPomodoro(true);
  pomo.active = true;
  pomo.phase = 'work';
  pomo.endTs = Date.now() + state.pomodoro.workMin * 60 * 1000;
  persistPomo();
  petSay(`开始专注 ${state.pomodoro.workMin} 分钟，加油！`, 'happy');
  pomo.timer = setInterval(() => {
    if (Date.now() >= pomo.endTs) {
      if (pomo.phase === 'work') {
        state.stats.pomodoroDone = (state.stats.pomodoroDone || 0) + 1;
        pomo.phase = 'break';
        pomo.endTs = Date.now() + state.pomodoro.breakMin * 60 * 1000;
        persistPomo();
        notify('🍅 专注完成', `休息 ${state.pomodoro.breakMin} 分钟吧~`);
        petSay('专注完成！休息一下~', 'happy');
        setTimeout(() => returnArrow('pomo-break'), 2500);
      } else {
        notify('🍅 休息结束', '可以开始下一个番茄了！');
        petSay('休息结束，继续加油？', 'normal');
        stopPomodoro();
        return;
      }
    }
    pomoBroadcast();
  }, 1000);
  pomoBroadcast();
}

function stopPomodoro(silent) {
  if (pomo.timer) clearInterval(pomo.timer);
  pomo = { active: false, phase: 'work', endTs: 0, timer: null };
  persistPomo();
  if (!silent) pomoBroadcast();
}

// 启动时恢复番茄钟：未到期继续计时；已到期只提示，不虚构完成次数
function restorePomodoroOnStartup() {
  const r = restorePomodoro(state.pomo, Date.now());
  if (r.action === 'resume') {
    pomo = { active: true, phase: r.phase, endTs: Date.now() + r.remainMs, timer: null };
    pomo.timer = setInterval(() => {
      if (Date.now() >= pomo.endTs) {
        if (pomo.phase === 'work') {
          state.stats.pomodoroDone += 1;
          pomo.phase = 'break';
          pomo.endTs = Date.now() + state.pomodoro.breakMin * 60 * 1000;
          persistPomo();
          notify('🍅 专注完成', `休息 ${state.pomodoro.breakMin} 分钟吧~`);
          petSay('专注完成！休息一下~', 'happy');
          setTimeout(() => returnArrow('pomo-break'), 2500);
        } else {
          notify('🍅 休息结束', '可以开始下一个番茄了！');
          petSay('休息结束，继续加油？', 'normal');
          stopPomodoro();
          return;
        }
      }
      pomoBroadcast();
    }, 1000);
    pomoBroadcast();
  } else if (r.action === 'expired') {
    state.pomo = null;
    saveState();
    pomoBroadcast();
    petSay(r.phase === 'work' ? '上次专注已经结束啦（未计入完成）' : '上次休息已经结束啦', 'normal');
  } else {
    pomoBroadcast();
  }
}

// ---------- IPC 安全包装：只信任本应用的两个窗口 ----------
function isTrustedSender(e) {
  const wc = e && e.sender;
  if (!wc) return false;
  return (petWin && wc === petWin.webContents) || (panelWin && wc === panelWin.webContents);
}
const registeredChannels = new Set();
function handle(channel, fn) {
  if (registeredChannels.has('h:' + channel)) {
    console.error('[ipc] duplicate handler registration ignored:', channel);
    return;
  }
  registeredChannels.add('h:' + channel);
  ipcMain.handle(channel, (e, ...args) => {
    if (!isTrustedSender(e)) throw new Error('untrusted sender');
    return fn(e, ...args);
  });
}
function on(channel, fn) {
  if (registeredChannels.has('o:' + channel)) {
    console.error('[ipc] duplicate listener registration ignored:', channel);
    return;
  }
  registeredChannels.add('o:' + channel);
  ipcMain.on(channel, (e, ...args) => {
    if (!isTrustedSender(e)) return;
    fn(e, ...args);
  });
}

// ---------- 对外状态（给面板用） ----------
function publicState() {
  return {
    form: state.form,
    hasCustomImage: !!customImagePath(),
    // UI 契约：布尔徽标状态（与 feed-state 事件形状一致）
    feed: {
      water: !!state.feed.waterRequest,
      meal: !!state.feed.mealRequest,
      mealSlot: state.feed.mealSlot || null,
      fedToday: {
        lunch: state.feed.lastMealFed.lunch === dateKey(Date.now()),
        dinner: state.feed.lastMealFed.dinner === dateKey(Date.now())
      }
    },
    water: state.water,
    sit: state.sit,
    pomodoro: state.pomodoro,
    dnd: state.dnd,
    theme: state.theme,
    autoLaunch: state.autoLaunch,
    quiet: state.quiet,
    vibe: !!state.vibe,
    senseKeys: state.senseKeys !== false,
    keySource: vibe.keySource,
    stats: state.stats,
    intimacy: intimacyDomain.stageOf(state.stats.intimacy),
    level: intimacyDomain.levelProgress(state.stats),
    milestones: intimacyDomain.milestoneState(state.stats),
    nextMilestone: intimacyDomain.nextMilestone(state.stats),
    daysTogether: intimacyDomain.daysTogether(state.stats),
    customFrames: customFrameList(),
    actionList: ACTION_KEYS.concat(['run']).map((k) => ({ key: k, label: ACTION_LABELS[k] || k })),
    selfActions: SELF_ACTION_KEYS.map((k) => ({ key: k, label: BEHAVIOR_LABELS[k] || k })),
    meetings: state.meetings,
    ddls: state.ddls,
    genJob: jobSnapshot(genJob) || state.genJob
  };
}

// ---------- 喂养领域函数（托盘 / IPC / 面板统一入口） ----------
function feedWater() {
  const now = Date.now();
  const r = feedDomain.feedWater(state, now);
  saveState();
  broadcastFeedState();
  if (r.counted) {
    if (petWin) petWin.webContents.send('pet-say', { action: 'drink', text: '咕噜咕噜~ 猫咪喝饱啦，主人也喝水了吗？', mood: 'happy' });
    notify('💧 喂水完成', '猫咪喝饱啦，主人也记得喝水~');
  } else {
    petSay('刚喝过啦，猫咪还饱着呢~', 'normal', true);
  }
  return r;
}

function feedFood() {
  const now = Date.now();
  const r = feedDomain.feedFood(state, now);
  saveState();
  broadcastFeedState();
  if (r.fed) {
    if (petWin) petWin.webContents.send('pet-say', { action: 'eat', text: '猫粮好吃~ 主人也要好好吃饭哦！', mood: 'happy' });
    notify('🍚 喂饭完成', '猫咪吃饱啦，主人也别忘了自己的饭~');
  } else {
    petSay('现在不是饭点，猫咪还不饿哦~', 'normal', true);
  }
  return r;
}

function drinkCheckin() {
  feedDomain.drinkCheckin(state, Date.now());
  saveState();
  broadcastFeedState();
  petSay('咕噜咕噜~ 谢谢主人！', 'happy', true);
  return state.stats;
}

function snoozeAll(minutes) {
  const mins = Math.min(120, Math.max(1, parseInt(minutes, 10) || 10));
  const now = Date.now();
  const until = now + mins * 60000;
  const hasWater = state.feed.waterRequest;
  const hasMeal = state.feed.mealRequest;
  // 有明确的待处理请求时只延后它；没有任何请求时才延后周期提醒
  if (hasWater || (!hasMeal && state.water.enabled)) {
    state.water.lastRemindTs = until - state.water.intervalMin * 60000;
    state.feed.waterRequest = false;
    state.feed.waterNagTs = 0;
  }
  if (hasMeal) {
    const slot = state.feed.mealSlot || mealSlotAt(now);
    if (slot) state.feed.lastMealRequest[slot] = '';
    state.feed.mealRequest = false;
    state.feed.mealNagTs = 0;
    state.feed.mealSlot = null;
    state.feed.mealRequestDate = '';
    state.feed.mealSnoozeUntil = until;
  }
  if (!hasWater && !hasMeal && state.sit.enabled) {
    state.sit.lastRemindTs = until - state.sit.intervalMin * 60000;
  }
  saveState();
  broadcastFeedState();
  petSay(`好的，${mins} 分钟后再提醒~`, 'normal', true);
  return mins;
}

// ---------- IPC ----------
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

handle('get-state', () => publicState());

handle('set-form', (e, form) => {
  const allowed = ['cat', 'robot', 'slime', 'custom'];
  if (!allowed.includes(form)) return { ok: false, error: 'invalid form', state: publicState() };
  setForm(form);
  return publicState();
});

// 自定义图片：读取当前图片为 dataURL（受 CSP 限制，用 data: 而非 file://）
handle('get-custom-image', () => customImageDataUrl());
handle('get-custom-frames', () => customFrames());

// 上传自定义图片：打开文件选择框，复制到 userData 后记忆
handle('upload-custom-image', async () => {
  const res = await dialog.showOpenDialog({
    title: '选择桌宠图片',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif'] }]
  });
  return processUploadFiles((res.filePaths || []).slice(0, MAX_UPLOAD_PHOTOS));
});

// 上传处理（对话框与自测钩子共用同一实现）
// 1) 校验魔数（含 HEIC）与体积 → 2) HEIC/超大图规整为 ≤1536 JPEG → 3) 快照落盘 → 4) 启动生成
async function processUploadFiles(files) {
  if (!files || !files.length) return { ok: false, error: 'no_files' };
  try {
    for (const f of files) {
      const st = fs.statSync(f);
      if (st.size > 20 * 1024 * 1024) return { ok: false, error: 'image_too_large' };
      if (!sniffImageTypeOfFile(f)) return { ok: false, error: 'invalid_image' };
    }
    const jobId = `upload-${Date.now()}-${++genSeq}`;
    const dir = app.getPath('userData');
    const plan = planUploadCopies(files, dir, jobId, MAX_UPLOAD_PHOTOS);
    for (const c of plan) {
      if (/\.heic?$/i.test(c.dest)) {
        // HEIC：系统缩略图通道解码（nativeImage 直接解 HEIC 为空），顺带落定 EXIF 方向
        const conv = await convertViaThumbnail(c.src);
        if (!conv) return { ok: false, error: 'heic_unsupported' };
        c.src = conv;
        c.dest = c.dest.replace(/\.heic?$/i, '.jpg');
      } else if (fs.statSync(c.src).size > 8 * 1024 * 1024) {
        // 大图：缩到 1536 长边（服务实测可收原图，但小图显著提速省内存；失败则原样直通）
        const conv = await resizeViaThumbnail(c.src, 1536);
        if (conv) c.src = conv;
      }
      fs.copyFileSync(c.src, c.dest);
    }
    const refs = plan.map((c) => c.dest);
    const dest = refs[0];
    cancelGenJob();
    state.customImage = dest;
    state.customImages = refs;
    state.customGenIdle = null;
    state.customGenWalk = null;
    state.customGenActions = null;
    state.customGenRunSeq = [];
    state.form = 'custom';
    saveState();
    refreshTrayMenu();
    const url = customImageDataUrl();
    if (petWin) { petWin.webContents.send('form-changed', 'custom'); petWin.webContents.send('custom-image-changed', url); }
    if (panelWin) panelWin.webContents.send('state-updated', publicState());
    startGenJob(dest, jobId, null, refs);
    return { ok: true, dataUrl: url, generating: genAvailable(), jobId };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

// HEIC/大图规整：系统缩略图服务解码（返回临时 JPEG 路径；失败返回 null）
// macOS 缩略图通道对部分 HEIC 在请求宽度 ≥1200 时返回 1024×1024 空白占位图（45721 字节、
// 跨文件字节级相同），且返回尺寸与请求不符；用安全宽度 800 请求，再放大到目标长边。
const THUMB_SAFE_WIDTH = 800;
async function convertViaThumbnail(src) {
  return resizeViaThumbnail(src, UPLOAD_MAX_EDGE);
}
async function resizeViaThumbnail(src, maxEdge) {
  try {
    const req = { width: THUMB_SAFE_WIDTH, height: THUMB_SAFE_WIDTH };
    let img = await nativeImage.createThumbnailFromPath(src, req);
    if (img.isEmpty()) return null;
    const size = img.getSize();
    // 占位图特征：正方形 1024 且与请求宽高不符 → 系统没真解出图，按失败处理
    if (size.width === 1024 && size.height === 1024 && (req.width !== 1024 || req.height !== 1024)) {
      return null;
    }
    if (size.width < maxEdge && size.height < maxEdge) {
      img = img.resize({ width: size.width >= size.height ? maxEdge : undefined, height: size.height > size.width ? maxEdge : undefined, quality: 'best' });
      if (img.isEmpty()) return null;
    }
    const tmp = path.join(os.tmpdir(), `mlm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`);
    fs.writeFileSync(tmp, img.toJPEG(88));
    return tmp;
  } catch (e) {
    return null;
  }
}

// 开发自测钩子：AUTO_UPLOAD_PATH=a.jpg,b.jpg 启动即走真实上传+生成路径
function maybeAutoUpload() {
  const raw = process.env.AUTO_UPLOAD_PATH;
  if (!raw) return;
  const files = raw.split(',').map((p) => p.trim()).filter(Boolean).slice(0, MAX_UPLOAD_PHOTOS);
  setTimeout(() => {
    console.log('[auto-upload]', files.length, 'files');
    Promise.resolve(processUploadFiles(files)).then((r) => {
      console.log('[auto-upload] result', JSON.stringify(r));
    }, (e) => console.log('[auto-upload] error', e && e.message));
  }, 2500);
}

// 生成任务查询 / 取消 / 重试失败项
handle('get-gen-job', () => jobSnapshot(genJob) || state.genJob);

// ---------- 生成服务配置（应用内可配置，凭据写入用户目录 0600） ----------
handle('get-gen-config', () => {
  const cfg = loadGenConfig() || {};
  return {
    available: genAvailable(),
    provider: cfg.provider === 'qianfan' ? 'qianfan' : 'inhouse',
    inhouse: {
      apiUrl: (cfg.inhouse && cfg.inhouse.apiUrl) || '',
      loginName: (cfg.inhouse && cfg.inhouse.loginName) || ''
    },
    qianfan: {
      apiUrl: (cfg.qianfan && cfg.qianfan.apiUrl) || 'https://qianfan.example.com/v2/images/generations',
      model: (cfg.qianfan && cfg.qianfan.model) || 'ernie-image-turbo',
      hasKey: !!(cfg.qianfan && cfg.qianfan.apiKey)
    },
    path: genConfigPath()
  };
});

handle('save-gen-config', (e, payload) => {
  const c = payload || {};
  const https = (u) => typeof u === 'string' && /^https:\/\//i.test(u);
  const provider = c.provider === 'qianfan' ? 'qianfan' : 'inhouse';
  const current = loadGenConfig() || {};
  const next = { provider };
  if (provider === 'inhouse') {
    if (!https(c.inhouse && c.inhouse.apiUrl)) return { ok: false, error: 'api_url_must_be_https' };
    next.inhouse = {
      apiUrl: String(c.inhouse.apiUrl).slice(0, 500),
      loginName: String((c.inhouse && c.inhouse.loginName) || '').slice(0, 200)
    };
  } else {
    if (!https(c.qianfan && c.qianfan.apiUrl)) return { ok: false, error: 'api_url_must_be_https' };
    const key = (c.qianfan && c.qianfan.apiKey) || (current.qianfan && current.qianfan.apiKey) || '';
    if (!key) return { ok: false, error: 'api_key_required' };
    next.qianfan = {
      apiUrl: String(c.qianfan.apiUrl).slice(0, 500),
      model: String((c.qianfan && c.qianfan.model) || 'ernie-image-turbo').slice(0, 80),
      apiKey: String(key).slice(0, 500)
    };
  }
  try {
    writeGenConfigFile(next);
    return { ok: true, available: genAvailable() };
  } catch (err) {
    return { ok: false, error: 'write_failed' };
  }
});

// 连通性诊断：只做 HEAD/OPTIONS，不发起计费生成
handle('test-gen-config', async () => {
  const cfg = loadGenConfig();
  if (!cfg) return { ok: false, error: 'not_configured' };
  const url = cfg.provider === 'qianfan' ? (cfg.qianfan && cfg.qianfan.apiUrl) : (cfg.inhouse && cfg.inhouse.apiUrl);
  if (!url || !/^https:\/\//i.test(url)) return { ok: false, error: 'insecure_url' };
  return new Promise((resolve) => {
    const { request } = require('https');
    const req = request(url, { method: 'HEAD', timeout: 8000 }, (res) => {
      res.resume();
      // 401/403 说明地址可达但需鉴权；2xx/405 说明可达
      if (res.statusCode === 401 || res.statusCode === 403) resolve({ ok: false, error: 'auth_failed', status: res.statusCode });
      else resolve({ ok: true, status: res.statusCode });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
    req.on('error', () => resolve({ ok: false, error: 'network_error' }));
    req.end();
  });
});
handle('cancel-gen', () => { cancelGenJob(); return jobSnapshot(genJob); });
// 重试缺失帧（IPC 与启动恢复共用）：缺帧判定统一走 hasFrameFor（姿势帧看状态、
// 骨骼部件看文件、跑步帧看序列槽位），与面板「重试失败项」语义一致。
function retryMissingFrames() {
  const src = state.customImage;
  if (!src || !fs.existsSync(src)) return { ok: false, error: 'no_source' };
  const only = [];
  if (!hasFrameFor('idle')) only.push('idle');
  GEN_REST.forEach((t) => { if (!hasFrameFor(t.key)) only.push(t.key); });
  // 奔跑序列缺帧就整组补齐（整组归一化要求同一次生成的统一比例）
  if (RUN_KEYS.some((k) => only.includes(k))) {
    RUN_KEYS.forEach((k) => { if (!only.includes(k)) only.push(k); });
  }
  if (!only.length) {
    // 没有缺帧时顺手把素材重做一遍归一化（纯本地计算，不调用生成服务）：
    // 奔跑序列重算整组缩放与播放顺序，姿势帧按目标高度收一遍体积
    const fixed = normalizeRunSequence();
    const shrunk = renormalizePoseFrames();
    if (fixed > 0 || shrunk > 0) { dataUrlCache.clear(); broadcastCustomImage(); }
    return { ok: true, nothingToDo: true, renormalized: fixed, reshrunk: shrunk };
  }
  const job = startGenJob(src, `retry-${Date.now()}`, only);
  return { ok: true, job: jobSnapshot(job) };
}
handle('retry-gen', () => retryMissingFrames());

// 帧缩略图：120px 宽，够看清画没画歪，又不至于把面板撑爆
handle('get-frame-thumbs', () => {
  const out = [];
  const push = (key, file) => {
    if (!file || !fs.existsSync(file)) return;
    let url = null;
    try {
      const img = nativeImage.createFromPath(file);
      if (!img.isEmpty()) url = img.resize({ width: 120 }).toDataURL();
    } catch (e) { /* ignore */ }
    out.push({ key, label: FRAME_LABELS[key] || key, url });
  };
  push('idle', state.customGenIdle);
  push('walk', state.customGenWalk);
  ACTION_KEYS.forEach((k) => push(k, (state.customGenActions || {})[k]));
  // 奔跑序列整组归一化，只能整组重做 → 画廊里只占一格
  const runFirst = (state.customGenRunSeq || []).filter(Boolean)[0];
  if (runFirst) push('run', runFirst);
  return out;
});

// 重做某一帧：先摘掉旧帧（否则生成任务会认为「已经有了」而跳过），再单独重画
handle('redo-frame', (e, poseName) => {
  const key = String(poseName || '');
  if (!REDO_POSES.has(key)) return { ok: false, error: 'invalid_pose' };
  const src = state.customImage;
  if (!src || !fs.existsSync(src)) return { ok: false, error: 'no_source' };
  if (!genAvailable()) return { ok: false, error: 'unavailable' };
  // 奔跑序列是一整组（统一比例才能归一化），重做就整组换掉
  const targets = key === 'run' ? RUN_KEYS.slice() : [key];
  for (const k of targets) {
    const file = frameFileOf(k);
    if (file) { try { fs.rmSync(file, { force: true }); } catch (err) { /* ignore */ } }
  }
  if (key === 'run') state.customGenRunSeq = [];
  else forgetFrame(key);
  saveState();
  dataUrlCache.clear();
  broadcastCustomImage();
  const job = startGenJob(src, `redo-${key}-${Date.now()}`, targets);
  return { ok: true, job: jobSnapshot(job) };
});

handle('set-water', (e, cfg) => {
  const c = cfg || {};
  state.water = Object.assign({}, state.water, {
    enabled: !!c.enabled,
    intervalMin: Math.min(240, Math.max(5, parseInt(c.intervalMin, 10) || 45))
  });
  state.water.lastRemindTs = Date.now();
  if (!state.water.enabled) {
    // 关闭提醒时清理待喂请求，避免徽标永久停留
    state.feed.waterRequest = false;
    state.feed.waterNagTs = 0;
    broadcastFeedState();
  }
  saveState();
  return publicState();
});

handle('add-meeting', (e, payload) => {
  const title = safeTitle(payload && payload.title);
  const ts = safeTs(payload && payload.ts);
  if (!title || !ts) return publicState();
  state.meetings.push({ id: uid(), title, ts });
  state.meetings.sort((a, b) => a.ts - b.ts);
  saveState();
  return publicState();
});

handle('remove-meeting', (e, id) => {
  state.meetings = state.meetings.filter((m) => m.id !== id);
  state.notifiedMeetings = clearMarks(state.notifiedMeetings, String(id));
  saveState();
  return publicState();
});

handle('add-ddl', (e, payload) => {
  const title = safeTitle(payload && payload.title);
  const ts = safeTs(payload && payload.ts);
  if (!title || !ts) return publicState();
  state.ddls.push({ id: uid(), title, ts });
  state.ddls.sort((a, b) => a.ts - b.ts);
  saveState();
  return publicState();
});

handle('remove-ddl', (e, id) => {
  state.ddls = state.ddls.filter((d) => d.id !== id);
  state.notifiedDdls = clearMarks(state.notifiedDdls, String(id));
  saveState();
  return publicState();
});

// 久坐
handle('set-sit', (e, cfg) => {
  const c = cfg || {};
  state.sit = Object.assign({}, state.sit, {
    enabled: !!c.enabled,
    intervalMin: Math.min(240, Math.max(10, parseInt(c.intervalMin, 10) || 60))
  });
  state.sit.lastRemindTs = Date.now();
  saveState();
  return publicState();
});

// 免打扰
handle('set-dnd', (e, cfg) => {
  const c = cfg || {};
  const okTime = (s) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
    if (!m) return false;
    return Number(m[1]) <= 23 && Number(m[2]) <= 59;
  };
  state.dnd = {
    enabled: !!c.enabled,
    start: okTime(c.start) ? c.start : state.dnd.start,
    end: okTime(c.end) ? c.end : state.dnd.end
  };
  saveState();
  return publicState();
});

// 番茄钟配置 + 控制
handle('set-pomodoro', (e, cfg) => {
  const c = cfg || {};
  state.pomodoro = {
    workMin: Math.min(120, Math.max(1, parseInt(c.workMin, 10) || 25)),
    breakMin: Math.min(60, Math.max(1, parseInt(c.breakMin, 10) || 5))
  };
  saveState();
  return publicState();
});
on('pomodoro-start', () => startPomodoro());
on('pomodoro-stop', () => stopPomodoro());

// 主题
handle('set-theme', (e, theme) => {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  saveState();
  return publicState();
});

// 开机自启
handle('set-autolaunch', (e, enabled) => {
  state.autoLaunch = !!enabled;
  try {
    app.setLoginItemSettings({ openAtLogin: state.autoLaunch, openAsHidden: true });
  } catch (err) { /* 某些平台/环境不支持 */ }
  saveState();
  return publicState();
});

// 亲密度 +1（桌宠被抚摸/互动）
handle('add-intimacy', (e, n) => {
  const now = Date.now();
  const today = dateKey(now);
  if (!state.stats.petDaily || state.stats.petDaily.date !== today) {
    state.stats.petDaily = { date: today, count: 0 };
  }
  const last = state.stats.lastPetTs || 0;
  const dailyLeft = Math.max(0, 20 - state.stats.petDaily.count);
  const delta = Math.min(10, Math.max(1, parseInt(n, 10) || 1), dailyLeft);
  if (now - last >= 30 * 1000 && delta > 0) {
    const before = intimacyDomain.stageOf(state.stats.intimacy);
    state.stats.intimacy += delta;
    state.stats.petCount = (state.stats.petCount || 0) + 1;
    state.stats.petDaily.count += delta;
    state.stats.lastPetTs = now;
    saveState();
    const after = intimacyDomain.stageOf(state.stats.intimacy);
    // 阶段提升：它自己会说出来
    if (after.level > before.level) {
      petSay(`我们更亲密啦，我现在是「${after.name}」的猫～`, 'happy', true);
    } else {
      const line = intimacyDomain.petReaction(state.stats.intimacy);
      if (!quiet) petSay(line, 'happy');
    }
    announceMilestones();
  }
  return state.stats;
});

// 里程碑播报：达成新里程碑时让桌宠说一句话（只说一次，靠 stats 里的计数判断）
function announceMilestones() {
  const done = intimacyDomain.milestoneState(state.stats);
  const fresh = done.find((m) => m.done && !state.stats.milestonesDone);
  if (!fresh) return;
  const known = state.stats.milestonesDone || {};
  const newly = done.filter((m) => m.done && !known[m.key]);
  if (!newly.length) return;
  for (const m of newly) known[m.key] = 1;
  state.stats.milestonesDone = known;
  saveState();
  const m = newly[newly.length - 1];
  const line = intimacyDomain.MILESTONE_LINES[m.key];
  if (line) petSay(line, 'happy', true);
}

// 陪它玩：它自己挑一个动作演给你看，亲密度 +1
handle('play-with-pet', () => {
  const now = Date.now();
  if (now - (state.stats.lastPlayTs || 0) < 10 * 1000) {
    return { ok: false, error: 'too_soon' };
  }
  state.stats.lastPlayTs = now;
  state.stats.intimacy += 1;
  state.stats.playCount = (state.stats.playCount || 0) + 1;
  saveState();
  petSay('来！陪我玩一会儿～', 'happy', true);
  // 亲密度越高，越常挑「黏人」的那几个动作
  const stage = intimacyDomain.stageOf(state.stats.intimacy).level;
  const pool = stage >= 2 ? ['rub', 'greet', 'sitlick', 'belly', 'tail'] : stage >= 1 ? ['rub', 'greet', 'sitlick'] : ['greet', 'tail'];
  const pick = pool[Math.floor(Math.random() * pool.length)];
  if (petWin) petWin.webContents.send('pet-say', { action: 'beh:' + pick });
  return { ok: true, stats: state.stats, action: pick };
});

// 喝水打卡（不计亲密度，仅统计）
handle('drink-water', () => drinkCheckin());

// 喂水 / 喂猫粮 / 稍后提醒：统一走领域函数
handle('feed-water', () => { feedWater(); return publicState(); });
handle('feed-food', () => { const r = feedFood(); return Object.assign({ ok: true }, r, { state: publicState() }); });
on('snooze', (e, minutes) => { snoozeAll(minutes); });

// 小游戏战绩（只接受 0/1 的增量）
// 安静模式
handle('set-quiet', (e, enabled) => {
  state.quiet = !!enabled;
  saveState();
  return publicState();
});

// 写代码氛围模式
handle('set-vibe', (e, enabled) => {
  setVibe(enabled);
  return publicState();
});
// 没有全局输入源时（如 Windows/Linux 未装 uiohook）：控制台内的按键也算敲击（只传“发生了”，不传键值）
// 有跨应用来源时不再重复计数；只有估算/无来源时才补上控制台内按键
on('vibe-key', () => {
  if (!keysWanted()) return;
  if (vibe.keySource === 'app-only' || vibe.keySource === 'hid-idle' || vibe.keySource === 'off') sendVibe('key');
});

// 感知键盘：只统计按键次数和节奏（不采集字符/键码/窗口），让小猫转耳、抬眼
function setSenseKeys(enabled) {
  state.senseKeys = !!enabled;
  saveState();
  if (keysWanted()) startVibeSources(); else stopVibeSources();
  if (petWin && !petWin.isDestroyed()) petWin.webContents.send('sense-keys', state.senseKeys);
  if (tray) refreshTrayMenu();
  if (panelWin && !panelWin.isDestroyed()) panelWin.webContents.send('state-updated', publicState());
}
handle('set-sense-keys', (e, enabled) => { setSenseKeys(enabled); return publicState(); });

// 纸箭头：扑中藏起，番茄休息开始或下次启动时归还一次
function returnArrow(reason) {
  if (!arrowDomain.shouldReturn(state.paperArrow, reason)) return false;
  if (!petWin || petWin.isDestroyed()) return false;
  petWin.webContents.send('arrow-return', { reason });
  return true;
}
on('arrow-caught', () => {
  state.paperArrow = arrowDomain.markCaught(state.paperArrow, Date.now());
  saveState();
});
on('arrow-returned', () => {
  state.paperArrow = arrowDomain.markReturned(state.paperArrow);
  saveState();
});

// 桌宠点击穿透控制：鼠标在宠物上时可交互，否则穿透
on('set-ignore-mouse', (e, ignore) => {
  if (petWin) petWin.setIgnoreMouseEvents(ignore, { forward: true });
});

// 手动拖拽桌宠窗口（比 -webkit-app-region 更可靠，且不受穿透影响）
handle('get-win-pos', () => {
  if (!petWin) return { x: 0, y: 0 };
  const [x, y] = petWin.getPosition();
  return { x, y };
});
on('set-win-pos', (e, x, y) => {
  if (!petWin || !Number.isFinite(x) || !Number.isFinite(y)) return;
  const [w, h] = petWin.getSize();
  const disp = screen.getDisplayNearestPoint({ x: Math.round(x), y: Math.round(y) });
  const p = clampToArea(x, y, w, h, disp.workArea);
  petWin.setPosition(p.x, p.y);
});
on('save-win-pos', (e, x, y) => {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  state.petPos = { x: Math.round(x), y: Math.round(y) };
  saveState();
});

on('pet-say', (e, msg) => {
  if (!msg || typeof msg !== 'object') return;
  const text = typeof msg.text === 'string' ? msg.text.slice(0, 200) : '';
  const mood = ['normal', 'happy', 'alert'].includes(msg.mood) ? msg.mood : 'normal';
  if (text) petSay(text, mood, true);
});
on('trigger-action', (e, name) => {
  const allowed = ['roll', 'groom', 'eat', 'sleep', 'drink', 'stretch', 'run'];
  if (!allowed.includes(name)) return;
  if (petWin) petWin.webContents.send('pet-say', { action: name });
});
on('open-panel', openPanel);

// ---------- 一键演示（路演用） ----------
let demoRunning = false;
let demoTimers = [];

function clearDemoTimers() {
  demoTimers.forEach((t) => clearTimeout(t));
  demoTimers = [];
  demoRunning = false;
}

function startDemoSequence() {
  if (demoRunning) return;
  demoRunning = true;
  const at = (ms, fn) => demoTimers.push(setTimeout(() => {
    try { fn(); } catch (e) { console.error('[demo]', e && e.message); }
  }, ms));
  const act = (name) => { if (petWin) petWin.webContents.send('pet-say', { action: name }); };
  const tab = (t) => { if (panelWin) panelWin.webContents.send('demo-tab', t); };

  openPanel();
  at(300, () => petSay('大家好，我是喵了么，你们的桌面小助手～', 'happy', true));
  at(2500, () => act('stretch'));
  at(6000, () => act('roll'));
  at(10500, () => { tab('pet'); petSay('这就是我啦，好看吗～', 'happy', true); });
  at(13500, () => act('groom'));
  at(17500, () => feedWater());
  at(19500, () => { feedFood(); });
  at(22500, () => { tab('focus'); petSay('专注时间，我陪你～', 'happy', true); });
  at(23500, () => startPomodoro());
  at(27000, () => { tab('pet'); petSay('想我了就点我呀～', 'happy', true); });
  at(32000, () => { clearDemoTimers(); });
}

handle('demo-start', () => { startDemoSequence(); return { ok: true }; });

// ---------- 写代码氛围模式：全局输入活动 ----------
// 隐私：只向桌宠转发 { kind, t }（key/click/mouse），绝不读取或传递键值内容。
// 来源优先级：可选依赖 uiohook-napi（全平台，需辅助功能权限）→ macOS ioreg 空闲时间轮询 → 仅鼠标 + 控制台内按键。
const vibe = { hook: null, keyProc: null, pollTimer: null, polling: false, demoTimer: null, lastCursor: null, cursorMovedAt: 0, lastMouseSent: 0, keySource: 'off' };
const VIBE_POLL_MS = 250;
const KEY_SOURCE_LABEL = { uiohook: '跨应用', 'cg-counter': '跨应用', 'hid-idle': '跨应用·估算', 'app-only': '仅应用内', off: '已关闭' };

// 「感知键盘」与氛围模式共用同一组输入源：任一开着就需要按键节奏
function keysWanted() { return state.senseKeys !== false || !!state.vibe; }

// 当前能感知到的按键范围：uiohook / cg-counter 为跨应用；hid-idle 是估算；app-only 只有控制台内按键
function setKeySource(src) {
  if (vibe.keySource === src) return;
  vibe.keySource = src;
  if (tray) refreshTrayMenu();
  if (petWin && !petWin.isDestroyed()) petWin.webContents.send('key-source', src);
  if (panelWin && !panelWin.isDestroyed()) panelWin.webContents.send('state-updated', publicState());
}

function sendVibe(kind, n) {
  if (!petWin || petWin.isDestroyed()) return;
  const msg = { kind, t: Date.now() };
  if (n > 1) msg.n = Math.min(50, n | 0);
  petWin.webContents.send('vibe-input', msg);
}

function startVibeHook() {
  let mod;
  try { mod = require('uiohook-napi'); } catch (e) { return false; }
  try {
    const hook = mod.uIOhook;
    hook.on('keydown', () => sendVibe('key'));
    hook.on('mousedown', () => sendVibe('click'));
    hook.start();
    vibe.hook = hook;
    return true;
  } catch (e) {
    console.log('[vibe] uiohook unavailable:', e && e.message);
    return false;
  }
}

// macOS 无需原生模块：HIDIdleTime 是距最近一次键鼠事件的纳秒数。
// 一个轮询周期内有输入、而光标没动 → 视为在敲键盘（估算值，每周期最多记一次）。
function pollHidIdle() {
  if (vibe.polling) return;
  vibe.polling = true;
  let out = '';
  let child;
  try {
    child = spawn('ioreg', ['-c', 'IOHIDSystem', '-r', '-k', 'HIDIdleTime', '-d', '1']);
  } catch (e) { vibe.polling = false; return; }
  child.stdout.on('data', (d) => { out += d; });
  child.on('error', () => { vibe.polling = false; });
  child.on('close', () => {
    vibe.polling = false;
    if (!keysWanted()) return;
    const m = out.match(/"HIDIdleTime"\s*=\s*(\d+)/);
    if (!m) return;
    const idleMs = Number(m[1]) / 1e6;
    if (idleMs < VIBE_POLL_MS && Date.now() - vibe.cursorMovedAt > VIBE_POLL_MS) sendVibe('key');
  });
}

// macOS 实时按键计数：CGEventSourceCounterForEventType 只返回 keyDown 的累计次数（不含键值），
// 每 50ms 输出一次增量，桌宠就能做到“敲一下飘一个符号”。子进程异常退出时回退到 ioreg 轮询。
const VIBE_KEY_SCRIPT = [
  "ObjC.import('CoreGraphics'); ObjC.import('Foundation');",
  'var out = $.NSFileHandle.fileHandleWithStandardOutput;',
  'var last = $.CGEventSourceCounterForEventType(1, 10);',
  'var lastF = $.CGEventSourceCounterForEventType(1, 12);',
  'var half = 0;',
  "out.writeData($('ready\\n').dataUsingEncoding($.NSUTF8StringEncoding));",
  'while (true) {',
  '  delay(0.05);',
  '  var c = $.CGEventSourceCounterForEventType(1, 10);',
  '  var f = $.CGEventSourceCounterForEventType(1, 12);',
  // 修饰键按下/抬起各算一次 flagsChanged：按下那一下就计 1（首键立即反馈），抬起不计
  '  var before = Math.floor((half + 1) / 2);',
  '  half += Math.max(0, f - lastF);',
  '  var n = Math.max(0, c - last) + (Math.floor((half + 1) / 2) - before);',
  "  if (n > 0) out.writeData($('k' + n + '\\n').dataUsingEncoding($.NSUTF8StringEncoding));",
  '  last = c; lastF = f;',
  '}'
].join('\n');

function startVibeKeyCounter() {
  let child;
  try {
    child = spawn('osascript', ['-l', 'JavaScript', '-e', VIBE_KEY_SCRIPT], { stdio: ['ignore', 'pipe', 'ignore'] });
  } catch (e) { return false; }
  vibe.keyProc = child;
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (t === 'ready') { if (vibe.keyProc === child) setKeySource('cg-counter'); continue; }
      const m = /^k(\d+)/.exec(t);
      if (!m) continue;
      // 一个 50ms 批次只发一条消息（带次数），首键即刻送达，渲染层再按节奏聚合
      sendVibe('key', Number(m[1]));
    }
  });
  const fallback = () => {
    if (vibe.keyProc !== child) return;
    vibe.keyProc = null;
    if (keysWanted() && !vibe.hook && !vibe.pollTimer) {
      vibe.pollTimer = setInterval(pollHidIdle, VIBE_POLL_MS);
      setKeySource('hid-idle');
    }
  };
  child.on('error', fallback);
  child.on('exit', fallback);
  return true;
}

function startVibeSources() {
  if (vibe.hook || vibe.pollTimer || vibe.keyProc) return;
  if (startVibeHook()) { setKeySource('uiohook'); return; }
  if (process.platform !== 'darwin') { setKeySource('app-only'); return; }
  if (startVibeKeyCounter()) return;   // 子进程报 ready 后才标记为 cg-counter
  vibe.pollTimer = setInterval(pollHidIdle, VIBE_POLL_MS);
  setKeySource('hid-idle');
}

// 休眠唤醒 / 解锁后计数器子进程可能已失效：整体重启输入源
function restartVibeSources() {
  stopVibeSources();
  if (keysWanted()) startVibeSources();
}

function stopVibeSources() {
  if (vibe.hook) {
    try { vibe.hook.removeAllListeners(); vibe.hook.stop(); } catch (e) { /* ignore */ }
    vibe.hook = null;
  }
  if (vibe.keyProc) {
    const p = vibe.keyProc;
    vibe.keyProc = null;
    try { p.kill(); } catch (e) { /* ignore */ }
  }
  if (vibe.pollTimer) { clearInterval(vibe.pollTimer); vibe.pollTimer = null; }
  setKeySource('off');
}

// 光标移动也算“氛围能量”（不计入连击/KPM），由 cursorTimer 调用
function trackVibeCursor(c) {
  const last = vibe.lastCursor;
  vibe.lastCursor = { x: c.x, y: c.y };
  if (!last || !keysWanted()) return;
  if (Math.abs(c.x - last.x) + Math.abs(c.y - last.y) < 4) return;
  const now = Date.now();
  vibe.cursorMovedAt = now;
  if (state.vibe && !vibe.hook && now - vibe.lastMouseSent >= 200) { vibe.lastMouseSent = now; sendVibe('mouse'); }
}

// 自测钩子：VIBE_DEMO=1 打开氛围模式，模拟“敲 3–6 秒、停 9–14 秒”的真实节奏，
// 能同时看到打字时睡在键盘边、停下后自己玩。
function startVibeDemo() {
  if (!state.vibe) setVibe(true);
  let typingUntil = Date.now() + 4000;
  let pauseUntil = 0;
  vibe.demoTimer = setInterval(() => {
    const now = Date.now();
    if (now < typingUntil) {
      if (Math.random() < 0.8) sendVibe(Math.random() < 0.05 ? 'click' : 'key');
      return;
    }
    if (!pauseUntil) { pauseUntil = now + 9000 + Math.random() * 5000; return; }
    if (now >= pauseUntil) { typingUntil = now + 3000 + Math.random() * 3000; pauseUntil = 0; }
  }, 90);
}

function setVibe(enabled) {
  state.vibe = !!enabled;
  saveState();
  if (keysWanted()) startVibeSources(); else stopVibeSources();
  if (petWin && !petWin.isDestroyed()) petWin.webContents.send('vibe-changed', state.vibe);
  if (tray) refreshTrayMenu();
  if (panelWin && !panelWin.isDestroyed()) panelWin.webContents.send('state-updated', publicState());
}

// ---------- 生命周期 ----------
let reminderTimer = null;
let cursorTimer = null;
// 找回磁盘上还在、但 store 已经不引用的生成帧（旧版重做跑步失败会清空整组）。
// 必须在任何 cleanupOldGenFiles 之前，也在建窗前，首帧就能用上
function recoverOrphanFrames() {
  if (!state.customGenIdle || !fs.existsSync(state.customGenIdle)) return [];
  try {
    const dir = app.getPath('userData');
    const picked = pickOrphanFrames(fs.readdirSync(dir), frameTs(path.basename(state.customGenIdle)));
    const full = (n) => (n ? path.join(dir, n) : null);
    picked.run = picked.run.map(full);
    Object.keys(picked.actions).forEach((k) => { picked.actions[k] = full(picked.actions[k]); });
    const plan = planRecovery(state, picked, (f) => fs.existsSync(f));
    if (!plan.changed.length) return [];
    state.customGenRunSeq = plan.state.customGenRunSeq;
    state.customGenActions = plan.state.customGenActions;
    plan.changed.filter((k) => k !== 'run').forEach((k) => {
      const f = state.customGenActions[k];
      if (keyFrameIfOpaque(f)) normalizePoseFrame(f);
    });
    saveState();
    if (plan.changed.includes('run')) normalizeRunSequence();
    dataUrlCache.clear();
    return plan.changed;
  } catch (e) { return []; }
}

// 已在 store 里但没带透明通道的姿势帧（早期生成的），启动时补抠一次
function keyExistingPoseFrames() {
  const files = Object.values(state.customGenActions || {}).filter((f) => f && fs.existsSync(f));
  let n = 0;
  files.forEach((f) => { if (keyFrameIfOpaque(f)) { normalizePoseFrame(f); n++; } });
  if (n) dataUrlCache.clear();
  return n;
}

app.whenReady().then(() => {
  recoverOrphanFrames();
  removeLegacyRigParts();
  keyExistingPoseFrames();
  createPetWindow();
  createPanelWindow();
  buildTray();
  let openedAsHidden = false;
  try { openedAsHidden = !!(app.getLoginItemSettings && app.getLoginItemSettings().wasOpenedAsHidden); } catch (err) { /* ignore */ }
  if (!openedAsHidden) openPanel(); // 手动启动展示面板；开机静默启动不打扰
  checkReminders();
  reminderTimer = setInterval(checkReminders, 20 * 1000); // 每 20 秒检查一次
  restorePomodoroOnStartup();

  if (process.env.DEMO_AUTOSTART === '1') setTimeout(startDemoSequence, 3000);
  maybeAutoUpload();
  // 自测钩子：RETRY_GEN=1 启动即对缺失帧重试（恢复被中断的生成）
  if (process.env.RETRY_GEN === '1') setTimeout(() => {
    const r = retryMissingFrames();
    console.log('[retry-gen]', JSON.stringify(r).slice(0, 200));
  }, 3000);
  // 自测钩子：GEN_RUN=1 只补 8 帧奔跑序列；RUN_DEMO=1 启动即跑一段（验收腿部动作）
  if (process.env.GEN_RUN === '1') setTimeout(() => {
    const src = state.customImage;
    if (!src || !fs.existsSync(src)) { console.log('[gen-run] no source photo'); return; }
    const job = startGenJob(src, `run-${Date.now()}`, RUN_KEYS);
    console.log('[gen-run]', JSON.stringify(job).slice(0, 200));
  }, 2000);
  if (process.env.RUN_DEMO === '1') setTimeout(() => {
    if (petWin) petWin.webContents.send('pet-say', { action: 'run' });
  }, 3500);
  if (keysWanted()) startVibeSources();
  else setKeySource('off');
  try {
    powerMonitor.on('resume', restartVibeSources);
    powerMonitor.on('unlock-screen', restartVibeSources);
  } catch (e) { /* ignore */ }
  // 启动安顿好之后，把上次扑中藏起的纸箭头推回来（只还一次）
  setTimeout(() => returnArrow('startup'), 8000);
  if (process.env.VIBE_DEMO === '1') setTimeout(startVibeDemo, 2500);
  // 静音实录钩子：只在设置了环境变量时生效
  const demoSend = (msg) => petWin && !petWin.isDestroyed() && petWin.webContents.send('pet-say', msg);
  const demoAt = (ms, fn) => setTimeout(fn, ms);
  if (process.env.KEY_DEMO === '1') {
    demoAt(2000, () => { demoSend({ action: 'demo-silent' }); demoSend({ action: 'groom-loop', ms: 16000 }); });
    demoAt(4500, () => sendVibe('key', 1));                       // 单敲：转耳，爪还举着
    [7000, 7350, 7700, 8100, 8500, 9300, 9700, 10100].forEach((t) => demoAt(t, () => sendVibe('key', 2)));  // 一串：抬眼
  }
  if (process.env.GROOM_DEMO === '1') {
    demoAt(2000, () => demoSend({ action: 'demo-silent' }));
    demoAt(2500, () => demoSend({ action: 'patrol' }));
  }
  if (process.env.TEASE_DEMO === '1') {
    demoAt(2000, () => demoSend({ action: 'demo-silent' }));
    demoAt(3000, () => demoSend({ action: 'tease-miss' }));
  }

  // 静音实录：PET_REC=<目录> 时每 100ms 截一次桌宠窗口（实际显示尺寸），只用于自测
  if (process.env.PET_REC) {
    const recDir = process.env.PET_REC;
    try { fs.mkdirSync(recDir, { recursive: true }); } catch (e) { /* ignore */ }
    let recN = 0;
    let recBusy = false;
    setInterval(() => {
      if (recBusy || !petWin || petWin.isDestroyed()) return;
      recBusy = true;
      const t = Date.now();
      const bx = petWin.getBounds();
      petWin.webContents.capturePage().then((img) => {
        const name = [String(recN++).padStart(5, '0'), t, bx.x, bx.y, bx.width, bx.height].join('_') + '.png';
        fs.writeFile(path.join(recDir, name), img.toPNG(), () => {});
      }).catch(() => {}).finally(() => { recBusy = false; });
    }, 100);
  }

  // 行为回放探针：PET_PROBE=<文件> 时每 50ms 记录一次渲染层状态（mode、类名、当前帧），只用于自测
  if (process.env.PET_PROBE) {
    const probeOut = process.env.PET_PROBE;
    const probeJs = "(()=>{const p=document.getElementById('pet');const w=p&&p.querySelector('.pet-photo-wrap');" +
      "const im=[...document.querySelectorAll('.pet-photo-img')].filter(i=>getComputedStyle(i).opacity>0.5).map(i=>(i.src||'').split('/').pop().slice(0,28));" +
      "return [typeof mode!=='undefined'?mode:'?',p?p.className:'',w?w.className:'',im.join('|')].join(' ; ')})()";
    let lastLine = '';
    setInterval(() => {
      if (!petWin || petWin.isDestroyed()) return;
      petWin.webContents.executeJavaScript(probeJs).then((line) => {
        if (line === lastLine) return;
        lastLine = line;
        fs.appendFile(probeOut, Date.now() + ' ' + line + '\n', () => {});
      }).catch(() => {});
    }, 50);
  }

  // 光标位置广播：让桌宠的视线/身体跟随用户（10Hz，轻量）
  cursorTimer = setInterval(() => {
    if (!petWin || petWin.isDestroyed()) return;
    try {
      const c = screen.getCursorScreenPoint();
      trackVibeCursor(c);
      const b = petWin.getBounds();
      petWin.webContents.send('cursor', {
        x: c.x - (b.x + b.width / 2),
        y: c.y - (b.y + b.height / 2)
      });
    } catch (e) { /* ignore */ }
  }, 100);

  // 上次退出时仍在运行的任务：标记为中断，避免面板显示虚假“生成中”
  if (state.genJob && state.genJob.status === 'running') {
    state.genJob = Object.assign({}, state.genJob, { status: 'failed', errorCode: 'interrupted', activePose: null, updatedAt: Date.now() });
    saveState();
  }

  // 同步开机自启设置
  try {
    app.setLoginItemSettings({ openAtLogin: !!state.autoLaunch, openAsHidden: true });
  } catch (err) { /* ignore */ }

  // 全局快捷键：Cmd/Ctrl+Shift+P 打开/隐藏控制台
  try {
    globalShortcut.register('CommandOrControl+Shift+P', () => {
      if (panelWin && panelWin.isVisible()) panelWin.hide();
      else openPanel();
    });
  } catch (err) { /* ignore */ }
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  if (reminderTimer) clearInterval(reminderTimer);
  if (cursorTimer) clearInterval(cursorTimer);
  if (vibe.demoTimer) clearInterval(vibe.demoTimer);
  stopVibeSources();
  clearDemoTimers();
  if (pomo.timer) clearInterval(pomo.timer);   // 只停计时器，保留 state.pomo 供下次续跑
  for (const child of genChildren) { try { child.kill('SIGKILL'); } catch (e) { /* already gone */ } }
  genChildren.clear();
});

app.on('activate', () => { openPanel(); });

app.on('window-all-closed', (e) => {
  // 保持常驻，不随窗口关闭退出
});

app.on('before-quit', () => { app.isQuitting = true; });

