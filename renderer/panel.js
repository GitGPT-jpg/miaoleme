// ---------- 工具 ----------
const $ = (id) => document.getElementById(id);

function fmt(ts) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function flash(btn, text) {
  if (!btn) return;
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => (btn.textContent = old), 1200);
}

function setIfIdle(el, v) { if (el && document.activeElement !== el) el.value = v; }

// ---------- 标签切换 ----------
function showTab(name) {
  document.querySelectorAll('.tab').forEach((t) => {
    const on = t.dataset.tab === name;
    t.classList.toggle('active', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.page').forEach((p) => p.classList.toggle('active', p.id === 'page-' + name));
}
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => showTab(tab.dataset.tab));
});
window.api.onDemoTab((t) => showTab(t));

// ---------- 形态 ----------
const FORM_AVATAR = { custom: '📷', cat: '🐱', robot: '🤖', slime: '🟢' };
const formBtns = document.querySelectorAll('.form-btn');
formBtns.forEach((btn) => {
  btn.addEventListener('click', async () => {
    const s = await window.api.setForm(btn.dataset.form);
    renderForm(s.form);
  });
});
function renderForm(form) {
  formBtns.forEach((b) => b.classList.toggle('active', b.dataset.form === form));
  const avatar = $('pet-avatar');
  if (!avatar) return;
  const preview = $('custom-preview');
  if (form === 'custom' && preview && preview.classList.contains('show') && preview.src) {
    avatar.innerHTML = '';
    const img = document.createElement('img');
    img.src = preview.src;
    img.alt = '';
    avatar.appendChild(img);
  } else {
    avatar.textContent = FORM_AVATAR[form] || '🐱';
  }
}

// ---------- 自定义图片上传 + 预览 ----------
const customPreview = $('custom-preview');
function loadCustomPreview() {
  window.api.getCustomImage().then((url) => {
    if (url) { customPreview.src = url; customPreview.classList.add('show'); }
    else customPreview.classList.remove('show');
    renderForm(currentForm);
  });
}
const UPLOAD_ERRORS = {
  image_too_large: '图片超过 20MB，请压缩后再试',
  invalid_image: '这不是有效的图片文件（支持 PNG/JPG/GIF/WebP/HEIC）',
  heic_unsupported: '这张 HEIC 照片本机解码失败，试试用「照片」App 导出为 JPG 再上传',
};
$('upload-img').addEventListener('click', async () => {
  const res = await window.api.uploadCustomImage();
  if (res && !res.ok && res.error) {
    genStatusEl.className = 'gen-status err';
    genStatusEl.textContent = '⚠️ ' + (UPLOAD_ERRORS[res.error] || '上传失败：' + res.error);
    return;
  }
  if (res && res.ok) {
    if (res.dataUrl) { customPreview.src = res.dataUrl; customPreview.classList.add('show'); }
    renderForm('custom');
    if (res.generating) setGenStatus({ state: 'generating', done: 0, total: 16, label: '准备中' });
    window.api.petSay({ text: '换上新形象啦~', mood: 'happy' });
  }
});

// ---------- 后台 3D 生成状态 ----------
const genStatusEl = $('gen-status');
const genProgEl = $('gen-progress');
const genProgFill = $('gen-progress-fill');
const genActionsEl = $('gen-actions');
const genCancelBtn = $('gen-cancel');
const genRetryBtn = $('gen-retry');

const GEN_STATE_MAP = { running: 'generating', completed: 'completed', partial: 'partial', failed: 'failed', cancelled: 'cancelled', unavailable: 'unavailable' };
function showGenActions(cancel, retry) {
  genActionsEl.style.display = (cancel || retry) ? 'flex' : 'none';
  genCancelBtn.style.display = cancel ? '' : 'none';
  genRetryBtn.style.display = retry ? '' : 'none';
  const goto = $('gen-goto-config');
  if (goto) goto.style.display = retry ? '' : 'none';
}
function setGenStatus(s) {
  genStatusEl.className = 'gen-status';
  genActionsEl.style.display = 'none';
  if (!s) { genStatusEl.textContent = ''; genProgEl.classList.remove('show'); return; }
  const st = GEN_STATE_MAP[s.state || s.status] || s.state || s.status;
  const total = s.total || 0;
  const ok = s.succeeded || 0;
  const bad = s.failed || 0;
  const done = s.done != null ? s.done : ok + bad;

  if (st === 'generating') {
    genStatusEl.classList.add('busy');
    genStatusEl.textContent = total
      ? `正在后台生成 3D 形象 ${done}/${total}${s.label ? '（' + s.label + '）' : ''}…`
      : '正在准备生成…';
    genProgEl.classList.add('show');
    genProgFill.style.width = total ? Math.round(done / total * 100) + '%' : '4%';
    showGenActions(true, false);
  } else if (st === 'completed') {
    genStatusEl.classList.add('ok');
    genStatusEl.textContent = `✅ 全部 ${total || ok} 个姿势生成完成并应用`;
    genProgFill.style.width = '100%';
    setTimeout(() => genProgEl.classList.remove('show'), 1500);
    loadCustomPreview();
  } else if (st === 'partial') {
    genStatusEl.classList.add('err');
    genStatusEl.textContent = `⚠️ 已生成 ${ok}/${total}，${bad} 项失败，可重试失败项`;
    genProgEl.classList.add('show');
    genProgFill.style.width = Math.round(ok / (total || 1) * 100) + '%';
    showGenActions(false, true);
    loadCustomPreview();
  } else if (st === 'cancelled') {
    genStatusEl.classList.add('err');
    genStatusEl.textContent = `⏹ 已取消生成（已完成 ${ok}/${total}）`;
    genProgEl.classList.remove('show');
    showGenActions(false, true);
    loadCustomPreview();
  } else if (st === 'failed') {
    genStatusEl.classList.add('err');
    genStatusEl.textContent = '❌ 生成失败，已保留原图与已完成帧；检查生成配置后可点「重试失败项」';
    genProgEl.classList.remove('show');
    showGenActions(false, true);
  } else if (st === 'unavailable') {
    genStatusEl.classList.add('err');
    genStatusEl.textContent = '⚠️ 未配置生成服务，当前使用原图；点「去配置生成服务」填写后即可自动生成';
    genProgEl.classList.remove('show');
  }
}
window.api.onGenStatus((s) => {
  setGenStatus(s);
  // 生成/重做完成后刷新画廊：新帧换了，缩略图也要跟着换
  if (s && (s.state === 'completed' || s.state === 'partial')) renderFrameGallery();
});

$('gen-cancel').addEventListener('click', async () => { await window.api.cancelGen(); });
$('gen-goto-config').addEventListener('click', () => { showTab('setting'); window.scrollTo(0, 0); });
$('gen-retry').addEventListener('click', async () => {
  const r = await window.api.retryGen();
  if (r && r.ok && !r.nothingToDo) {
    setGenStatus(Object.assign({ state: 'generating', succeeded: 0, failed: 0 }, r.job || {}));
  }
});

async function refreshGenJob() {
  try {
    const job = await window.api.getGenJob();
    if (job) setGenStatus(job);
  } catch (e) { /* 忽略 */ }
}

// ---------- 喝水 / 久坐 ----------
const waterEnabled = $('water-enabled');
const waterInterval = $('water-interval');
$('water-save').addEventListener('click', async () => {
  await window.api.setWater({
    enabled: waterEnabled.checked,
    intervalMin: Math.max(5, parseInt(waterInterval.value || '45', 10))
  });
  flash($('water-save'), '已保存');
});
function renderWater(water) {
  if (!water) return;
  waterEnabled.checked = !!water.enabled;
  setIfIdle(waterInterval, water.intervalMin);
}

const sitEnabled = $('sit-enabled');
const sitInterval = $('sit-interval');
$('sit-save').addEventListener('click', async () => {
  await window.api.setSit({ enabled: sitEnabled.checked, intervalMin: parseInt(sitInterval.value || '60', 10) });
  flash($('sit-save'), '已保存');
});
function renderSit(sit) {
  if (!sit) return;
  sitEnabled.checked = !!sit.enabled;
  setIfIdle(sitInterval, sit.intervalMin);
}

// ---------- 会议 / DDL ----------
$('meet-add').addEventListener('click', async () => {
  const title = $('meet-title').value.trim();
  const time = $('meet-time').value;
  if (!title || !time) return;
  const s = await window.api.addMeeting({ title, ts: new Date(time).getTime() });
  $('meet-title').value = '';
  $('meet-time').value = '';
  renderMeetings(s.meetings);
});
const lastListJson = { meet: '', ddl: '' };
function renderMeetings(list) {
  const ul = $('meet-list');
  const sig = JSON.stringify(list);
  if (sig === lastListJson.meet) return;
  lastListJson.meet = sig;
  ul.innerHTML = '';
  if (!list.length) { ul.innerHTML = '<div class="empty">还没有会议安排</div>'; return; }
  const now = Date.now();
  list.forEach((m) => {
    const li = document.createElement('li');
    const past = m.ts <= now;
    if (past) li.classList.add('past');
    else if (m.ts - now < 30 * 60 * 1000) li.classList.add('soon');
    li.innerHTML = `<div class="meta"><span class="t">${escapeHtml(m.title)}</span><span class="d">${fmt(m.ts)}${past ? ' · 已过' : ''}</span></div>`;
    const del = document.createElement('button');
    del.className = 'del'; del.textContent = '删除';
    del.onclick = async () => renderMeetings((await window.api.removeMeeting(m.id)).meetings);
    li.appendChild(del);
    ul.appendChild(li);
  });
}
$('ddl-add').addEventListener('click', async () => {
  const title = $('ddl-title').value.trim();
  const time = $('ddl-time').value;
  if (!title || !time) return;
  const s = await window.api.addDdl({ title, ts: new Date(time).getTime() });
  $('ddl-title').value = '';
  $('ddl-time').value = '';
  renderDdls(s.ddls);
});
function renderDdls(list) {
  const ul = $('ddl-list');
  const sig = JSON.stringify(list);
  if (sig === lastListJson.ddl) return;
  lastListJson.ddl = sig;
  ul.innerHTML = '';
  if (!list.length) { ul.innerHTML = '<div class="empty">暂无 DDL，安心摸鱼</div>'; return; }
  const now = Date.now();
  list.forEach((d) => {
    const li = document.createElement('li');
    const expired = d.ts <= now;
    if (expired) li.classList.add('past');
    else if (d.ts - now < 24 * 60 * 60 * 1000) li.classList.add('soon');
    const left = d.ts - now;
    const leftTxt = left > 0 ? `剩 ${Math.ceil(left / 3600000)} 小时` : '已到期';
    li.innerHTML = `<div class="meta"><span class="t">${escapeHtml(d.title)}</span><span class="d">${fmt(d.ts)} · ${leftTxt}</span></div>`;
    const del = document.createElement('button');
    del.className = 'del'; del.textContent = '删除';
    del.onclick = async () => renderDdls((await window.api.removeDdl(d.id)).ddls);
    li.appendChild(del);
    ul.appendChild(li);
  });
}

// ---------- 番茄钟 ----------
const pomoWork = $('pomo-work');
const pomoBreak = $('pomo-break');
const pomoRing = $('pomo-ring');
$('pomo-cfg-save').addEventListener('click', async () => {
  const s = await window.api.setPomodoro({ workMin: parseInt(pomoWork.value, 10), breakMin: parseInt(pomoBreak.value, 10) });
  pomoWork.value = s.pomodoro.workMin;
  pomoBreak.value = s.pomodoro.breakMin;
  $('pomo-time').textContent = String(s.pomodoro.workMin).padStart(2, '0') + ':00';
  flash($('pomo-cfg-save'), '已保存');
});
$('pomo-start').addEventListener('click', () => window.api.pomodoroStart());
$('pomo-stop').addEventListener('click', () => window.api.pomodoroStop());
window.api.onPomodoroTick((p) => {
  const m = Math.floor(p.remain / 60), s = p.remain % 60;
  $('pomo-time').textContent = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  const phaseEl = $('pomo-phase');
  pomoRing.classList.remove('run', 'break');
  const total = p.total || (p.phase === 'break' ? 300 : 1500);
  const pct = total ? Math.max(0, Math.min(1, 1 - p.remain / total)) * 360 : 0;
  pomoRing.style.setProperty('--pct', pct.toFixed(1) + 'deg');
  if (!p.active) { phaseEl.textContent = '准备开始'; }
  else if (p.phase === 'work') { phaseEl.textContent = '专注中…'; pomoRing.classList.add('run'); }
  else { phaseEl.textContent = '休息中…'; pomoRing.classList.add('break'); }
});

// ---------- 动作帧画廊：看得见哪一帧画坏了，并能单独重做 ----------
const frameGrid = $('frame-grid');
async function renderFrameGallery() {
  if (!frameGrid) return;
  const list = await window.api.getFrameThumbs();
  if (!list || !list.length) {
    frameGrid.innerHTML = '<p class="hint">还没有生成动作帧——上传照片后会自动生成。</p>';
    return;
  }
  frameGrid.innerHTML = '';
  list.forEach((f) => {
    const cell = document.createElement('div');
    cell.className = 'frame-cell';
    if (f.url) {
      const img = document.createElement('img');
      img.src = f.url;
      img.alt = f.label;
      cell.appendChild(img);
    } else {
      const ph = document.createElement('span');
      ph.className = 'empty-frame';
      ph.textContent = '·';
      cell.appendChild(ph);
    }
    const name = document.createElement('span');
    name.className = 'frame-name';
    name.textContent = f.label;
    cell.appendChild(name);
    const redo = document.createElement('button');
    redo.className = 'redo-frame';
    redo.textContent = '↻';
    redo.title = `重做「${f.label}」这一帧`;
    redo.setAttribute('aria-label', `重做${f.label}这一帧`);
    redo.addEventListener('click', () => redoFrame(f.key, f.label, redo));
    cell.appendChild(redo);
    frameGrid.appendChild(cell);
  });
}

async function redoFrame(key, label, btn) {
  const msg = key === 'run'
    ? '要重画整组奔跑帧吗？会调用生成服务重新生成 8 帧。'
    : `要重画「${label}」这一帧吗？会调用生成服务重新生成一张。`;
  if (!window.confirm(msg)) return;
  if (btn) btn.disabled = true;
  const r = await window.api.redoFrame(key);
  if (r && r.ok) {
    setGenStatus(Object.assign({ state: 'generating', succeeded: 0, failed: 0 }, r.job || {}));
    window.api.petSay({ text: '好，我重新画一张~', mood: 'happy' });
  } else {
    if (btn) btn.disabled = false;
    const why = {
      invalid_pose: '这一帧不支持重做',
      no_source: '找不到原始照片，先重新上传',
      unavailable: '还没配置生成服务'
    };
    genStatusEl.className = 'gen-status err';
    genStatusEl.textContent = '⚠️ ' + (why[r && r.error] || '重做失败');
  }
}

// ---------- 动作清单：按钮、画廊、自发行为都用主进程下发的同一份 ----------
const ACTION_ICONS = { roll: '🙃', groom: '👅', eat: '🍚', drink: '💧', sleep: '😴', stretch: '🙆', run: '🏃' };
function renderActionList(list) {
  const grid = $('action-grid');
  if (!grid) return;
  grid.innerHTML = '';
  (list || []).forEach((a) => {
    const btn = document.createElement('button');
    btn.className = 'act-btn';
    btn.dataset.act = a.key;
    const icon = document.createElement('i');
    icon.textContent = ACTION_ICONS[a.key] || '🐾';
    btn.appendChild(icon);
    btn.appendChild(document.createTextNode(a.label));
    btn.addEventListener('click', () => window.api.triggerAction(a.key));
    grid.appendChild(btn);
  });
}

function renderSelfActions(list) {
  const box = $('self-actions');
  if (!box) return;
  box.innerHTML = '';
  if (!list || !list.length) return;
  const label = document.createElement('div');
  label.className = 'label';
  label.textContent = `它自己还会这些（${list.length} 种，随心情挑着来）`;
  box.appendChild(label);
  const chips = document.createElement('div');
  chips.className = 'self-chips';
  list.forEach((a) => {
    const chip = document.createElement('span');
    chip.className = 'self-chip';
    chip.textContent = a.label;
    chips.appendChild(chip);
  });
  box.appendChild(chips);
}

// ---------- 你们的相处：阶段、里程碑、陪伴天数 ----------
function renderBond(s) {
  const stage = s.intimacy || null;
  const stageName = $('st-intimacy-stage');
  if (stageName && stage) stageName.textContent = stage.name;
  const days = $('bond-days');
  if (days) days.textContent = `一起 ${s.daysTogether || 1} 天`;
  const stageLine = $('bond-stage');
  if (stageLine && stage) {
    const next = stage.next
      ? `再攒 ${stage.next.need} 点亲密度，它就是「${stage.next.name}」的猫了。`
      : '你们已经是最好的朋友了。';
    stageLine.textContent = `${stage.tagline} ${next}`;
  }
  const list = $('milestone-list');
  if (list) {
    list.innerHTML = '';
    (s.milestones || []).forEach((m) => {
      const chip = document.createElement('span');
      chip.className = 'milestone' + (m.done ? ' done' : '');
      const tick = document.createElement('span');
      tick.className = 'tick';
      tick.textContent = m.done ? '✓' : '○';
      chip.appendChild(tick);
      chip.appendChild(document.createTextNode(m.label));
      list.appendChild(chip);
    });
  }
  const next = $('next-milestone');
  if (next) {
    const m = s.nextMilestone;
    if (!m) {
      next.innerHTML = '<span>所有里程碑都达成了 🎉</span>';
    } else {
      next.innerHTML = `<span>下一个：${escapeHtml(m.label)}（${m.current}/${m.total}）</span><div class="bar"><i style="width:${m.pct}%"></i></div>`;
    }
  }
}

// ---------- 主题 ----------
function applyTheme(theme) {
  document.body.setAttribute('data-theme', theme);
  $('theme-toggle').textContent = theme === 'dark' ? '☀️' : '🌙';
  const dk = $('theme-dark');
  if (dk) dk.checked = theme === 'dark';
}
$('theme-toggle').addEventListener('click', async () => {
  const next = document.body.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  const s = await window.api.setTheme(next);
  applyTheme(s.theme);
});
$('theme-dark').addEventListener('change', async (e) => {
  const s = await window.api.setTheme(e.target.checked ? 'dark' : 'light');
  applyTheme(s.theme);
});

// ---------- 统计 / 养成 ----------
let currentForm = 'custom';
function renderStats(stats) {
  const s = stats || { intimacy: 0, waterDone: 0, pomodoroDone: 0 };
  $('st-intimacy').textContent = s.intimacy || 0;
  $('st-water').textContent = s.waterDone || 0;
  $('st-pomo').textContent = s.pomodoroDone || 0;
  const exp = (s.intimacy || 0) + (s.waterDone || 0) * 2 + (s.pomodoroDone || 0) * 5;
  const level = Math.floor(exp / 20) + 1;
  const pct = (exp % 20) / 20 * 100;
  $('st-level').textContent = 'Lv.' + level;
  $('level-text').textContent = 'Lv.' + level;
  $('level-pct').textContent = Math.round(pct) + '%';
  const ring = $('level-ring');
  if (ring) ring.style.setProperty('--deg', (pct * 3.6).toFixed(1) + 'deg');
  $('level-hint').textContent = `再获得 ${20 - (exp % 20)} 点成长值就升级啦~`;
}
$('pet-praise').addEventListener('click', async () => {
  const stats = await window.api.addIntimacy(1);
  renderStats(stats);
  // 反应文案由主进程按亲密度给（生疏时躲一下，熟了就黏上来），这里不再自己写死
  refreshBond();
});

// 陪它玩：它自己挑一个动作演给你看，亲密度 +1
$('pet-play').addEventListener('click', async () => {
  const r = await window.api.playWithPet();
  if (r && r.ok) {
    renderStats(r.stats);
    flash($('pet-play'), '它来啦！');
    refreshBond();
  } else {
    flash($('pet-play'), r && r.error === 'too_soon' ? '它还没缓过来' : '暂时不能玩');
  }
});

// 亲密度面板刷新（阶段/里程碑/天数都从主进程拿）
async function refreshBond() {
  const s = await window.api.getState();
  renderBond(s);
  renderStats(s.stats);
}

// ---------- 免打扰 ----------
const dndEnabled = $('dnd-enabled');
const dndStart = $('dnd-start');
const dndEnd = $('dnd-end');
$('dnd-save').addEventListener('click', async () => {
  await window.api.setDnd({ enabled: dndEnabled.checked, start: dndStart.value, end: dndEnd.value });
  flash($('dnd-save'), '已保存');
});
function renderDnd(dnd) {
  if (!dnd) return;
  dndEnabled.checked = !!dnd.enabled;
  setIfIdle(dndStart, dnd.start);
  setIfIdle(dndEnd, dnd.end);
}

// ---------- 通用开关 ----------
$('autolaunch').addEventListener('change', async (e) => { await window.api.setAutoLaunch(e.target.checked); });
$('demo-start').addEventListener('click', () => window.api.startDemo());
$('quiet-mode').addEventListener('change', async (e) => { await window.api.setQuiet(e.target.checked); });
let vibeOn = false;
$('vibe-mode').addEventListener('change', async (e) => {
  const s = await window.api.setVibe(e.target.checked);
  vibeOn = !!(s && s.vibe);
});
let senseOn = true;
$('sense-keys').addEventListener('change', async (e) => {
  const s = await window.api.setSenseKeys(e.target.checked);
  if (s) renderKeySource(s);
});
const KEY_SOURCE_TEXT = { uiohook: '当前：跨应用', 'cg-counter': '当前：跨应用', 'hid-idle': '当前：跨应用（按空闲时长估算）', 'app-only': '当前：只能感知应用内按键', off: '' };
function renderKeySource(s) {
  senseOn = s.senseKeys !== false;
  $('sense-keys').checked = senseOn;
  const on = senseOn || !!s.vibe;
  $('key-source').textContent = on ? ' · ' + (KEY_SOURCE_TEXT[s.keySource] || '当前：启动中') : '';
}
document.addEventListener('keydown', (e) => {
  if ((vibeOn || senseOn) && !e.repeat) window.api.vibeKey();
});

// ---------- 喂水 / 喂猫粮 ----------
$('feed-water-btn').addEventListener('click', async () => {
  await window.api.feedWater();
  flash($('feed-water-btn'), '喂好啦 💧');
});
$('feed-food-btn').addEventListener('click', async () => {
  const r = await window.api.feedFood();
  if (r && r.state && r.state.feed) renderMealStatus(r.state.feed);
  flash($('feed-food-btn'), r && r.fed ? '喂好啦 🍚' : '现在不是饭点');
});
function renderMealStatus(feed) {
  const el = $('meal-status');
  if (!el || !feed) return;
  const fed = feed.fedToday || {};
  const slotName = feed.mealSlot === 'dinner' ? '晚餐' : feed.mealSlot === 'lunch' ? '午餐' : '';
  const parts = [`午餐${fed.lunch ? '✅' : '待喂'}`, `晚餐${fed.dinner ? '✅' : '待喂'}`];
  if (feed.meal) parts.push(`它正在讨${slotName || '饭'}`);
  el.textContent = parts.join(' · ');
}

// ---------- 图像生成服务配置 ----------
const genProvider = $('gen-provider');
const genInhouseFields = $('gen-inhouse-fields');
const genQianfanFields = $('gen-qianfan-fields');
const genConfigMsg = $('gen-config-msg');
const genConfigState = $('gen-config-state');

function toggleGenProvider() {
  const isQ = genProvider.value === 'qianfan';
  genInhouseFields.style.display = isQ ? 'none' : '';
  genQianfanFields.style.display = isQ ? '' : 'none';
}
genProvider.addEventListener('change', toggleGenProvider);

async function loadGenConfig() {
  const c = await window.api.getGenConfig();
  genProvider.value = c.provider || 'inhouse';
  $('gen-inhouse-url').value = c.inhouse.apiUrl || '';
  $('gen-inhouse-login').value = c.inhouse.loginName || '';
  $('gen-qianfan-url').value = c.qianfan.apiUrl || '';
  $('gen-qianfan-model').value = c.qianfan.model || '';
  $('gen-qianfan-key').value = '';
  genConfigState.textContent = c.available ? '✅ 已配置' : '⚠️ 未配置（上传只显示原图）';
  toggleGenProvider();
}
$('gen-save').addEventListener('click', async () => {
  const provider = genProvider.value;
  const payload = { provider };
  if (provider === 'inhouse') {
    payload.inhouse = {
      apiUrl: $('gen-inhouse-url').value.trim(),
      loginName: $('gen-inhouse-login').value.trim()
    };
  } else {
    payload.qianfan = {
      apiUrl: $('gen-qianfan-url').value.trim(),
      model: $('gen-qianfan-model').value.trim(),
      apiKey: $('gen-qianfan-key').value.trim()
    };
  }
  const r = await window.api.saveGenConfig(payload);
  if (r && r.ok) {
    genConfigMsg.className = 'gen-status ok';
    genConfigMsg.textContent = '✅ 已保存，可用「测试连接」验证';
    genConfigState.textContent = r.available ? '✅ 已配置' : '⚠️ 仍不可用';
    $('gen-qianfan-key').value = '';
  } else {
    genConfigMsg.className = 'gen-status err';
    const map = {
      api_url_must_be_https: '接口地址必须以 https:// 开头',
      api_key_required: '请填写 API Key',
      write_failed: '写入配置失败，请检查磁盘权限'
    };
    genConfigMsg.textContent = '⚠️ ' + (map[r && r.error] || '保存失败');
  }
});
$('gen-test').addEventListener('click', async () => {
  genConfigMsg.className = 'gen-status busy';
  genConfigMsg.textContent = '正在测试连接…';
  const r = await window.api.testGenConfig();
  const map = {
    not_configured: '尚未配置生成服务',
    insecure_url: '接口地址必须为 https',
    auth_failed: '地址可达，但鉴权失败（检查 login-name / API Key）',
    timeout: '连接超时，请检查网络或地址',
    network_error: '网络不可达'
  };
  if (r && r.ok) {
    genConfigMsg.className = 'gen-status ok';
    genConfigMsg.textContent = `✅ 地址可达（HTTP ${r.status}）`;
  } else {
    genConfigMsg.className = 'gen-status err';
    genConfigMsg.textContent = '⚠️ ' + (map[r && r.error] || '测试失败');
  }
});

// ---------- 初始化 ----------
function renderAll(s) {
  currentForm = s.form || 'custom';
  renderForm(currentForm);
  renderMealStatus(s.feed);
  renderWater(s.water);
  renderSit(s.sit);
  renderDnd(s.dnd);
  renderStats(s.stats);
  applyTheme(s.theme || 'light');
  if (s.pomodoro) { setIfIdle(pomoWork, s.pomodoro.workMin); setIfIdle(pomoBreak, s.pomodoro.breakMin); }
  $('autolaunch').checked = !!s.autoLaunch;
  $('quiet-mode').checked = !!s.quiet;
  vibeOn = !!s.vibe;
  $('vibe-mode').checked = vibeOn;
  renderKeySource(s);
  renderMeetings(s.meetings);
  renderDdls(s.ddls);
  renderPetStatus(s);
  renderActionList(s.actionList);
  renderSelfActions(s.selfActions);
  renderBond(s);
}

// 桌宠当前在干嘛：喂粮请求 / 免打扰 / 番茄钟，用一句话交代
function renderPetStatus(s) {
  const el = $('pet-status');
  if (!el) return;
  const feed = s.feed || {};
  let text = '在桌面上陪着你';
  if (feed.meal) text = feed.mealSlot === 'dinner' ? '想要晚饭 🍚' : '想要午饭 🍚';
  else if (feed.waterRequest) text = '有点渴了 💧';
  else if (s.pomodoro && s.pomodoro.active) text = '趴在键盘边陪你专注';
  el.textContent = text;
}

async function init() {
  const s = await window.api.getState();
  renderAll(s);
  loadCustomPreview();
  renderFrameGallery();
  if (s.genJob) setGenStatus(s.genJob); else refreshGenJob();
  loadGenConfig();
}
window.api.onStateUpdated((s) => renderAll(s));
init();
