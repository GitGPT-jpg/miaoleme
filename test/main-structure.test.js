// 结构性回归：防止 IPC 注册代码被误插进普通函数（曾导致 petSay 每次调用重复注册而崩溃）
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { ACTION_KEYS } = require('../lib/store');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf-8');

function extractFunctionBody(name) {
  const start = SRC.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  const brace = SRC.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < SRC.length; i++) {
    if (SRC[i] === '{') depth++;
    else if (SRC[i] === '}') {
      depth--;
      if (depth === 0) return SRC.slice(brace, i + 1);
    }
  }
  throw new Error('unbalanced braces in ' + name);
}

test('petSay / notify 内不得包含 IPC 注册调用', () => {
  for (const name of ['petSay', 'notify']) {
    const body = extractFunctionBody(name);
    assert.equal(/handle\s*\(|(^|[^.\w])on\s*\(\s*['"]/.test(body), false, `${name} 内不应出现 handle()/on() 注册`);
  }
});

test('每个 IPC channel 只注册一次', () => {
  const channels = [...SRC.matchAll(/^(?:handle|on)\(\s*'([^']+)'/gm)].map((m) => m[1]);
  const seen = new Map();
  for (const ch of channels) seen.set(ch, (seen.get(ch) || 0) + 1);
  const dup = [...seen.entries()].filter(([, n]) => n > 1);
  assert.deepEqual(dup, [], '发现重复注册的 channel');
  assert.ok(channels.length >= 20, '应注册了全部 IPC 通道');
});

test('关键通道存在', () => {
  for (const ch of ['feed-water', 'feed-food', 'get-state', 'upload-custom-image', 'add-meeting', 'add-ddl', 'pomodoro-start']) {
    assert.match(SRC, new RegExp(`^(?:handle|on)\\('${ch}'`, 'm'), `缺少通道 ${ch}`);
  }
});

test('与桌宠无关的功能已砍掉（吃饭转盘/小游戏/复盘/食物寿命）', () => {
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf-8');
  const panelHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.html'), 'utf-8');
  const panelJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.js'), 'utf-8');
  const panelCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.css'), 'utf-8');
  // IPC 通道与前端接口
  assert.equal(/record-rps|set-meal-menu/.test(SRC), false, '主进程不得再有转盘/小游戏通道');
  assert.equal(/recordRps|setMealMenu/.test(preload), false, 'preload 不得再暴露转盘/小游戏接口');
  // 界面与脚本
  for (const needle of ['page-game', 'page-meal', 'page-review', 'id="wheel"', 'memory-grid', 'reaction-box', 'rps-result', 'meal-custom']) {
    assert.equal(panelHtml.includes(needle), false, `控制台不该再有 ${needle}`);
  }
  assert.equal(/WheelMath|Rps|rps|memory-grid|reaction-box|猜数字|翻牌/.test(panelJs), false, '面板脚本不该再有转盘/小游戏代码');
  assert.equal(/\.wheel|\.rps|\.memory-grid|\.reaction-box/.test(panelCss), false, '样式不该再有转盘/小游戏样式');
  // 模块文件一并删除
  for (const file of ['lib/wheel.js', 'lib/lifebite.js', 'lib/review.js', 'renderer/lifebite.js', 'renderer/review.js', 'renderer/lifebite.css', 'renderer/review.css']) {
    assert.equal(fs.existsSync(path.join(__dirname, '..', file)), false, `${file} 应已删除`);
  }
  // 控制台只留桌宠主线的四个标签
  const tabs = [...panelHtml.matchAll(/data-tab="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabs, ['pet', 'remind', 'focus', 'setting'], '控制台应只剩 桌宠/提醒/专注/设置 四个标签');
});

test('退出路径保留番茄快照（不得调用 stopPomodoro 清空）', () => {
  const idx = SRC.indexOf("app.on('will-quit'");
  assert.ok(idx > 0);
  const block = SRC.slice(idx, idx + 500);
  assert.equal(/stopPomodoro\s*\(/.test(block), false, 'will-quit 内不应调用 stopPomodoro');
  assert.match(block, /clearInterval\(pomo\.timer\)/);
});

test('回归：上传入口不得引用未定义的 refs/常量', () => {
  assert.equal(/RIG_PARTS_BODY|RIG_PARTS_HEAD|RIG_PARTS_TAIL/.test(SRC), false, '内置骨骼常量引用已修复');
  const idx = SRC.indexOf("handle('upload-custom-image'");
  assert.ok(idx > 0);
  const block = SRC.slice(idx, idx + 2200);
  assert.match(block, /planUploadCopies\(files/, '上传入口使用 planUploadCopies');
  assert.match(block, /const refs = plan\.map/, 'refs 有定义后再使用');
});

test('骨骼动画已彻底下线（部件锚点写死，换照片会把头画到屁股上）', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf-8');
  const panel = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.html'), 'utf-8');
  const panelJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.js'), 'utf-8');
  const petHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.html'), 'utf-8');
  // 渲染层不得再有骨骼部件的绘制与开关
  for (const fn of ['drawRig', 'loadRig', 'enableRig', 'disableRig', 'pickHead', 'drawHeadWarped']) {
    assert.equal(pet.includes(`function ${fn}(`), false, `渲染层不得再有 ${fn}`);
  }
  assert.equal(/\brigOn\b/.test(pet), false, '不得再有 rigOn 开关');
  assert.equal(/WarpMath/.test(pet), false, 'warp 只服务于骨骼，不应残留');
  // IPC 与界面入口一并撤掉
  assert.equal(/get-rig-parts|set-display-mode|rig-refresh|display-mode-changed/.test(SRC), false, '主进程不得再有骨骼/展示模式 IPC');
  assert.equal(/getRigParts|setDisplayMode|onRigRefresh|onDisplayModeChanged/.test(preload), false, 'preload 不得再暴露骨骼接口');
  assert.equal(/display-mode|骨骼/.test(panel), false, '控制台不得再有形象展示下拉');
  assert.equal(/display-mode|displayMode/.test(panelJs), false, '控制台脚本不得再切展示模式');
  assert.equal(/rig-canvas|lib\/warp\.js/.test(petHtml), false, '桌宠页不得再有骨骼画布');
  // 部件素材与模块一并删除
  for (const file of ['lib/rig.js', 'lib/warp.js', 'assets/rig-body.png', 'assets/rig-head.png', 'assets/rig-tail.png']) {
    assert.equal(fs.existsSync(path.join(__dirname, '..', file)), false, `${file} 应已删除`);
  }
  // 生成任务不再排骨骼部件，少生成 5 个素材
  const genRest = SRC.slice(SRC.indexOf('const GEN_REST = ['), SRC.indexOf('function hasFrameFor'));
  assert.equal(genRest.includes('rig-'), false, 'GEN_REST 里不得再有骨骼部件');
  // 只允许剩下「清理旧骨骼部件文件」这两处提及
  const cleanupBodies = [extractFunctionBody('removeLegacyRigParts'), extractFunctionBody('cleanupOldGenFiles')];
  const outside = cleanupBodies.reduce((acc, body) => acc.split(body).join('\n'), SRC)
    .split('\n').filter((l) => l.includes('rig-') && !/^\s*\/\//.test(l));
  assert.deepEqual(outside, [], '主进程除清理旧部件外不得再引用骨骼');
});

test('写实模式接管骨骼的手感：跟着光标看、摆尾、缺闭眼帧就眯眼', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.css'), 'utf-8');
  // 光标事件仍要接上，并驱动写实照片的朝向
  assert.match(pet, /window\.api\.onCursor\(/, '必须继续接收光标位置');
  assert.match(pet, /gazeTarget = GazeMath\.gazeFromOffset\(p\.x, p\.y, 600\)/, '光标偏移换算成视线');
  const gaze = pet.slice(pet.indexOf('function applyGazePose('), pet.indexOf('function startGazeLoop('));
  assert.match(gaze, /pet\.style\.rotate/, '写实模式要把目光落到元素上');
  assert.match(gaze, /gaze\.x \* 3\.4/, '光标左右要影响转向幅度');
  assert.match(gaze, /Math\.sin\(t \* \(moving \? 3\.4 : 0\.8\)\)/, '待机要有摆尾节奏');
  assert.match(pet, /startGazeLoop\(\);/, '启动时要开启目光跟随');
  // 没有闭眼帧的照片改用「眯眼」，不再瞪着眼发呆
  assert.match(pet, /restartClass\(pet, 'photo-squint'\)/, '缺闭眼帧时走眯眼');
  assert.match(css, /#pet\.photo-squint \.pet-photo-wrap \{ animation: photoSquint/, '眯眼要有对应的动画');
  assert.match(css, /prefers-reduced-motion[\s\S]*#pet\.photo-squint \.pet-photo-wrap \{ animation: none/, '减少动态效果时眯眼也要停');
});

test('回归：上传必须支持 HEIC（解码转 JPEG 后落盘）与大图缩放', () => {
  const idx = SRC.indexOf("async function processUploadFiles");
  assert.ok(idx > 0, 'processUploadFiles 应为 async（内部等待解码）');
  const block = SRC.slice(idx, idx + 2600);
  assert.match(block, /convertViaThumbnail\(c\.src\)/, 'HEIC 走系统缩略图解码');
  assert.match(block, /c\.dest = c\.dest\.replace\(\/\\\.heic\?\$\/i, '\.jpg'\)/, 'HEIC 快照改存 .jpg');
  assert.match(block, /resizeViaThumbnail\(c\.src, 1536\)/, '大图缩到 1536 长边');
  assert.match(block, /heic_unsupported/, '解码失败返回可读错误');
  assert.match(SRC, /createThumbnailFromPath/, '使用系统缩略图通道（原生 EXIF 方向）');
  assert.match(SRC, /extensions: \['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif'\]/, '文件选择框允许 HEIC');
});

test('回归：HEIC 缩略图解码必须用安全宽度（≥1536 会返回空白占位图）', () => {
  const idx = SRC.indexOf('THUMB_SAFE_WIDTH');
  assert.ok(idx > 0, '应定义 THUMB_SAFE_WIDTH');
  assert.match(SRC, /const THUMB_SAFE_WIDTH = 800;/, '安全宽度用 800');
  const fn = SRC.indexOf('async function resizeViaThumbnail');
  const block = SRC.slice(fn, fn + 900);
  assert.match(block, /width: THUMB_SAFE_WIDTH/, '解码请求使用安全宽度');
  assert.equal(/width: maxEdge/.test(block), false, '不得直接用目标宽度请求缩略图');
});

test('回归：占位图检测（返回 1024 方形且与请求不符视为解码失败）', () => {
  const fn = SRC.indexOf('async function resizeViaThumbnail');
  const block = SRC.slice(fn, fn + 1100);
  assert.match(block, /size\.width === 1024 && size\.height === 1024/, '检测 1024×1024 占位图');
  assert.match(block, /return null;/, '占位图按失败处理');
});

test('奔跑序列：8 帧任务进入 GEN_REST，并带站立帧参考', () => {
  const P = require('../lib/prompts');
  assert.equal(require('../lib/run').RUN_FRAMES, 8);
  assert.equal(P.RUN_POSES.length, 8, '应有 8 个姿势提示词');
  for (const tag of ['CONTACT-A', 'DOWN-A', 'PASSING-A', 'FLIGHT-A', 'CONTACT-B', 'DOWN-B', 'PASSING-B', 'FLIGHT-B']) {
    assert.ok(P.RUN_POSES.some((p) => p.startsWith(tag)), `缺少姿势 ${tag}`);
  }
  assert.match(P.RUN_PREFIX, /STRICT SIDE VIEW facing RIGHT/, '公共前缀必须锁死侧视朝右');
  assert.match(P.RUN_PREFIX, /body axis is perfectly HORIZONTAL/, '身体必须水平');
  assert.match(P.RUN_PREFIX, /FULLY TRANSPARENT background/, '透明底');
  // 每帧是独立一次生成，模型看不到别的帧：姿势描述不得跨帧指代
  for (const pose of P.RUN_POSES) {
    assert.equal(/mirror of/i.test(pose), false, '不得写「mirror of X」：' + pose.slice(0, 24));
  }
  assert.ok(P.RUN_TASKS.every((t) => t.useIdleRef === true), '奔跑帧需带站立帧做身份参考');
  assert.deepEqual(P.RUN_KEYS, ['run-1', 'run-2', 'run-3', 'run-4', 'run-5', 'run-6', 'run-7', 'run-8']);
  assert.match(SRC, /\.concat\(GEN_RUN_TASKS\)/, 'GEN_REST 必须包含奔跑任务');
});

test('提示词只有一份：main.js 不再内联，走 lib/prompts.js', () => {
  assert.match(SRC, /require\('\.\/lib\/prompts'\)/, 'main.js 从共享模块取提示词');
  assert.equal(/Turn the person\/pet\/subject in this photo/.test(SRC), false, 'main.js 不应再内联提示词正文');
  const tool = fs.readFileSync(path.join(__dirname, '..', 'tools', 'gen-frames.js'), 'utf-8');
  assert.match(tool, /require\('\.\.\/lib\/prompts'\)/, '补帧工具也用同一份提示词');
  assert.equal(/Turn the subject in this photo/.test(tool), false, '工具里不应再抄一份提示词');
});

test('生成的动作键必须在 store 白名单内（否则生成完被 sanitizer 丢掉）', () => {
  const P = require('../lib/prompts');
  const block = SRC.slice(SRC.indexOf('const GEN_REST = ['), SRC.indexOf('function hasFrameFor'));
  const keys = [...block.matchAll(/key: '([a-z0-9-]+)'/g)].map((m) => m[1])
    .filter((k) => k !== 'walk' && !k.startsWith('run-'));
  assert.ok(keys.length >= 5, '至少 5 个动作帧');
  for (const k of keys) {
    assert.ok(ACTION_KEYS.includes(k), `动作键 ${k} 不在 store 白名单里，重启后会被丢掉`);
    assert.ok(typeof P.ACTIONS[k] === 'string' && P.ACTIONS[k].length > 80, `缺少 ${k} 的提示词`);
  }
});

test('奔跑帧写入序列槽位，不得混进动作帧', () => {
  const body = extractFunctionBody('applyFrameToState');
  assert.match(body, /runIndexOfKey\(key\) >= 0/, '必须识别 run-N 键');
  assert.match(body, /state\.customGenRunSeq = seq/, '写入 customGenRunSeq');
  const runBranch = body.indexOf('runIndexOfKey(key) >= 0');
  const actionBranch = body.indexOf('customGenActions = Object.assign');
  assert.ok(runBranch < actionBranch, '奔跑分支必须在 actions 兜底分支之前');
});

test('生成帧必须下发 runSeq，且奔跑帧不走逐帧高度归一化', () => {
  const frames = extractFunctionBody('customFrames');
  assert.match(frames, /const runSeq = customRunSeq\(\)/, '用户生成帧返回 runSeq');
  assert.match(frames, /walkSeq: customWalkSeq\(runSeq\)/, '自定义猫走路用四腿步态帧');
  assert.match(frames, /runSeq: seq\.run/, '内置猫返回自己的 8 帧跑步序列');
  // 内置猫是 3D 素材而不是用户原图：raw-photo 会套白边卡片 + object-fit:cover，把透明帧裁掉
  assert.match(frames, /generated: true\s*\/\/ 内置猫/, '内置猫必须标成 generated，避免被当成原图');
  const run = extractFunctionBody('customRunSeq');
  assert.match(run, /frames\.length >= 4/, '少于 4 帧凑不出步态，视为无序列');
  assert.match(run, /frameMs: RUN_FRAME_MS/);
  const gen = extractFunctionBody('genAvatarFrame');
  assert.match(gen, /if \(!isRun\) normalizePoseFrame\(outPath\)/, '奔跑帧不得逐帧按高度归一化');
  assert.match(gen, /\(poseName === 'idle' \|\| isRun\) \? null : poseRefBox/, '奔跑帧不套站立帧比例门');
  assert.match(SRC, /normalizeRunSequence\(\) > 0/, '任务结束后整组归一化并刷新');
});

test('清理不得删掉刚生成的奔跑帧', () => {
  const body = extractFunctionBody('cleanupOldGenFiles');
  assert.match(body, /\.concat\(state\.customGenRunSeq \|\| \[\]\)/, 'keep 集合必须含奔跑序列');
});

test('奔跑序列按整组重做：缺一帧就全部重生成', () => {
  const start = extractFunctionBody('startGenJob');
  assert.match(start, /const runSeqComplete = RUN_KEYS\.every/, '整组完整性判定');
  assert.match(start, /if \(runIndexOfKey\(k\) >= 0\) return runSeqComplete/, '缺帧时所有奔跑帧都算缺');
  assert.match(start, /state\.customGenRunSeq = \[\]/, '重做前清空旧槽位，避免新旧比例混播');
  const retry = extractFunctionBody('retryMissingFrames');
  assert.match(retry, /RUN_KEYS\.some\(\(k\) => only\.includes\(k\)\)/, '重试时奔跑序列整组入列');
  assert.match(retry, /const fixed = normalizeRunSequence\(\)/, '无缺帧时也重做归一化与播放顺序（不调生成服务）');
  assert.match(retry, /const shrunk = renormalizePoseFrames\(\)/, '无缺帧时顺手把姿势帧按目标高度收一遍体积');
});

test('播放顺序由实测体长决定，不信提示词标号', () => {
  const body = extractFunctionBody('normalizeRunSequence');
  assert.match(body, /const lens = plan\.items\.map\(\(it\) => it\.w\)/, '按归一化后的帧宽量体长');
  assert.match(body, /orderRunCycle\(lens\)/, '体长决定播放顺序');
  assert.match(body, /state\.customGenRunSeq = order\.map/, '把播放顺序写回槽位');
  assert.match(body, /order\.some\(\(idx, k\) => lens\[idx\] !== lens\[k\]\)/, '节奏没变就不重写（等长帧互换无意义）');
  assert.match(body, /const placed = plan\.items\.every/, '已是目标摆放就不重编码');
  assert.match(SRC, /orderRunCycle/, 'main.js 必须引入 orderRunCycle');
});

test('渲染层：奔跑用硬切轮播 + dt 位移，不得 crossfade', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const start = pet.indexOf('function setRunFrame(');
  assert.ok(start >= 0, 'setRunFrame not found');
  const block = pet.slice(start, pet.indexOf('function runTargetX('));
  assert.match(block, /RunMath\.pickRunFrames\(F\.runSeq/, '真帧优先选帧');
  assert.match(block, /hardCutTo\(/, '必须硬切');
  assert.equal(/crossfadeTo\(/.test(block), false, '奔跑帧间隔太短，不得交叉淡化');
  assert.match(block, /classList\.toggle\('run-seq', real\)/, '真帧时标记 run-seq 以关闭 CSS 缩放步态');
  const step = pet.slice(pet.indexOf('function stepRun('), pet.indexOf('function stopRun('));
  assert.match(step, /RunMath\.runStep\(dt\)/, '位移必须按 dt 推进（90 px/s）');
});

test('渲染层：硬切必须作废未完成的淡化（停跑后立刻起跑会被旧淡化拉回去）', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const fade = pet.slice(pet.indexOf('function runFade('), pet.indexOf('function crossfadeTo('));
  assert.match(fade, /const gen = \+\+fadeGen/, '淡化开始时记下代数');
  assert.equal((fade.match(/if \(gen !== fadeGen\) return;/g) || []).length, 2, 'apply 与定时器回调都要校验代数');
  const cut = pet.slice(pet.indexOf('function hardCutTo('), pet.indexOf('function preloadRunFrames('));
  assert.match(cut, /fadeGen\+\+/, '硬切自增代数，作废在途淡化');
  assert.match(cut, /photoA\.onload = null/, '同时清掉在途淡化的 onload 回调');
});

test('喂水有画面：自定义形象也生成喝水帧', () => {
  const P = require('../lib/prompts');
  assert.match(SRC, /key: 'drink', prompt: GEN_ACTION_PROMPTS\.drink, label: '喝水'/, 'GEN_REST 必须包含喝水帧');
  assert.match(P.ACTIONS.drink, /water bowl/, '喝水提示词存在');
  // 喂水会给桌宠发 action:'drink'，没有这一帧时 playAction 直接 return（只有气泡没动作）
  assert.match(SRC, /send\('pet-say', \{ action: 'drink'/);
});

test('渲染层：位移一律按 dt 推进，奔跑与走路同一套推进', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const step = pet.slice(pet.indexOf('const WALK_SPEED'), pet.indexOf('function stopWander('));
  assert.match(step, /RunMath\.runStep\(dt, WALK_SPEED\)/, '走路必须按 dt 推进（每帧固定像素会随刷新率变速）');
  assert.equal(/const speed = 1\.6/.test(pet), false, '不得保留每帧固定像素的走路速度');
});

test('渲染层：冲刺目标夹在可见工作区内，隐藏时收尾', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const target = pet.slice(pet.indexOf('function runTargetX('), pet.indexOf('function startRunDash('));
  assert.match(target, /Math\.max\(left, Math\.min\(right, target\)\)/, '落点必须夹进可见区，否则贴边原地踏步');
  assert.match(target, /sc\.availLeft/, '多屏要用 availLeft 定位当前屏幕');
  const vis = pet.slice(pet.indexOf("document.addEventListener('visibilitychange'"), pet.indexOf("pet.addEventListener('mouseenter'"));
  assert.match(vis, /if \(mode === 'run'\) stopRun\(\)/, '窗口隐藏时结束奔跑，避免再露面时定格在跑步帧');
});

test('渲染层：真帧序列下 CSS 不叠加缩放步态', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.css'), 'utf-8');
  assert.match(css, /#pet\.form-custom\.running \.pet-photo-img \{[^}]*animation: none/, '奔跑时关闭浮动/摇摆动画');
  assert.match(css, /running\.run-seq \.pet-photo-img \{[^}]*width: 200px/, '真帧用加宽的展示框装横向画布');
  assert.match(css, /running:not\(\.run-seq\) \.pet-photo-img \{\s*animation: runGallop/, 'runGallop 只用于无真帧的兜底');
  assert.match(css, /#pet\.form-custom\.running \.pet-shadow \{[^}]*shadowRun/, '保留影子节奏');
  assert.match(css, /#pet\.form-custom\.running\.face-left \.pet-photo-img \{ transform: scaleX\(-1\); \}/, '向左跑用 scaleX(-1)');
});

function petFnBody(pet, name) {
  const start = pet.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `pet.js: function ${name} not found`);
  const brace = pet.indexOf('{', start);
  let depth = 0;
  for (let i = brace; i < pet.length; i++) {
    if (pet[i] === '{') depth++;
    else if (pet[i] === '}' && --depth === 0) return pet.slice(brace, i + 1);
  }
  return '';
}

test('渲染层：键盘注意力只叠加耳/眼，首键不打断舔爪，停手后接着舔同一帧', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const feed = petFnBody(pet, 'feedAttention');
  assert.match(feed, /groomPaused = true/);
  assert.match(feed, /hardCutTo\(ear\)/);
  assert.doesNotMatch(feed, /bumpSession|setIdle|playAction/, '注意力不得接管全身');
  const tick = petFnBody(pet, 'attTick');
  assert.match(tick, /groomPaused = false/);
  assert.match(tick, /groomIdx % g\.frames\.length/);
  assert.match(petFnBody(pet, 'startGroom'), /if \(groomPaused\) return/);
  // 按键在写代码开关判断之前喂给注意力：不开写代码模式也能感知
  const vi = petFnBody(pet, 'onVibeInput');
  assert.ok(vi.indexOf('feedAttention') >= 0 && vi.indexOf('feedAttention') < vi.indexOf('vibeOn'));
});

test('渲染层：拖拽/菜单/切换形象会作废注意力、巡视与逗猫', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const life = petFnBody(pet, 'interruptOwnLife');
  ['clearAttention', 'clearPatrol', 'clearTease'].forEach((f) => assert.match(life, new RegExp(f)));
  ['beginDrag', 'applyForm', 'playAction', 'playBehavior', 'enterNap', 'setIdle'].forEach((f) =>
    assert.match(petFnBody(pet, f), /interruptOwnLife\(\)/, `${f} 必须打断自主生活`));
  // 巡视/逗猫的延时回调都校验 session，旧回调自动失效
  assert.match(petFnBody(pet, 'patrolLater'), /session !== mySession/);
  assert.match(petFnBody(pet, 'teaseLater'), /session !== mySession/);
});

test('动作清单统一：按钮/画廊/自发行为用同一份，且上传上限与参考图轮换', () => {
  const seq = fs.readFileSync(path.join(__dirname, '..', 'lib', 'sequences.js'), 'utf-8');
  const panelJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.js'), 'utf-8');
  const panelHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.html'), 'utf-8');
  // 清单只有一份定义，控制台不再自己写一套
  assert.match(seq, /const ACTION_LABELS = \{/, '要有统一的动作名表');
  assert.match(seq, /const BEHAVIOR_LABELS = \{/, '要有统一的自发行为名表');
  assert.match(SRC, /actionList: ACTION_KEYS\.concat/, '主进程要下发动作清单');
  assert.match(SRC, /selfActions: SELF_ACTION_KEYS\.map/, '主进程要下发自发行为清单');
  assert.match(panelJs, /renderActionList\(s\.actionList\)/, '控制台按钮用下发的清单');
  assert.match(panelJs, /renderSelfActions\(s\.selfActions\)/, '自发行为区也要用下发的清单');
  assert.equal(/data-act="roll"/.test(panelHtml), false, '动作按钮不该再硬编码在 HTML 里');
  assert.match(panelHtml, /id="action-grid"/, '要有动作按钮容器');
  assert.match(panelHtml, /id="self-actions"/, '要有自发行为区');
  // 上传上限统一，且多张照片要轮流进参考图
  assert.match(SRC, /const MAX_UPLOAD_PHOTOS = 8/, '上传上限 8 张');
  assert.match(SRC, /const GEN_MAX_REFS = 4/, '单次参考图上限 4 张');
  assert.match(SRC, /list = base\.slice\(start, start \+ GEN_MAX_REFS\)/, '参考图要轮换窗口');
});

test('亲密度有后果：阶段下发、里程碑可见、陪玩与摸它都有反馈', () => {
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf-8');
  const panelHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.html'), 'utf-8');
  const panelJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.js'), 'utf-8');
  const petJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  // 主进程：阶段/里程碑下发 + 陪玩 + 阶段提升播报
  assert.match(SRC, /intimacy: intimacyDomain\.stageOf\(state\.stats\.intimacy\)/, '要下发亲密度阶段');
  assert.match(SRC, /milestones: intimacyDomain\.milestoneState/, '要下发里程碑');
  assert.match(SRC, /daysTogether: intimacyDomain\.daysTogether/, '要下发陪伴天数');
  assert.match(SRC, /handle\('play-with-pet'/, '要有陪它玩的通道');
  assert.match(SRC, /announceMilestones\(\)/, '里程碑达成要播报');
  assert.match(SRC, /intimacyDomain\.petReaction/, '摸它的反应要随亲密度变');
  assert.match(preload, /playWithPet:/, 'preload 要暴露陪玩');
  // 控制台：阶段徽标、相处卡片、里程碑列表
  assert.match(panelHtml, /id="st-intimacy-stage"/, '头部要显示亲密度阶段');
  assert.match(panelHtml, /id="milestone-list"/, '要有里程碑列表');
  assert.match(panelHtml, /id="bond-days"/, '要显示一起多少天');
  assert.match(panelHtml, /id="pet-play"/, '要有陪它玩按钮');
  assert.match(panelJs, /renderBond\(s\)/, '控制台要渲染相处面板');
  // 桌宠：亲密度进入行为选择
  assert.match(petJs, /intimacy/, '桌宠要拿到亲密度');
  assert.match(petJs, /sinceWakeMs: Date\.now\(\) - lastWakeAt, intimacy/, '亲密度要参与自发行为挑选');
});

test('动作帧画廊：控制台能看帧、能单独重做', () => {
  const preload = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf-8');
  const panelHtml = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.html'), 'utf-8');
  const panelJs = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.js'), 'utf-8');
  const panelCss = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'panel.css'), 'utf-8');
  // 主进程：帧清单 + 缩略图 + 重做接口
  assert.match(SRC, /handle\('get-frame-thumbs'/, '要有缩略图接口');
  assert.match(SRC, /handle\('redo-frame'/, '要有重做接口');
  assert.match(SRC, /REDO_POSES = new Set\(\[/, '重做要有白名单');
  assert.match(SRC, /forgetFrame\(key\)/, '重做前要先摘掉旧帧引用，否则会被当成「已有」跳过');
  assert.match(SRC, /startGenJob\(src, `redo-/, '重做要走生成任务');
  // preload 暴露
  assert.match(preload, /redoFrame:/, 'preload 要暴露 redoFrame');
  assert.match(preload, /getFrameThumbs:/, 'preload 要暴露 getFrameThumbs');
  // 控制台有画廊与重做按钮
  assert.match(panelHtml, /id="frame-grid"/, '桌宠页要有帧画廊');
  assert.match(panelJs, /renderFrameGallery/, '要有渲染画廊的逻辑');
  assert.match(panelJs, /window\.api\.redoFrame\(key\)/, '重做按钮要调 redoFrame');
  assert.match(panelCss, /\.frame-grid/, '画廊要有样式');
  assert.match(panelCss, /\.redo-frame/, '重做按钮要有样式');
});

test('渲染层：拖拽锚点尚未拿到时，移动松手不当成轻点', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const calls = [];
  const initialDrag = { ready: false, moved: false, mx: 20, my: 30 };
  const state = {
    drag: { ...initialDrag },
    pet: { classList: { remove() {} } },
    noteClick: () => false,
    playTapReaction: () => calls.push('tap'),
    say: () => calls.push('bubble'),
    scheduleWander: () => calls.push('wander')
  };
  const release = vm.runInNewContext(`(function endDrag(e) ${petFnBody(pet, 'endDrag')})`, state);
  release({ button: 2, screenX: 30, screenY: 30 });
  assert.ok(state.drag, '其他鼠标键松开不能结束左键拖拽');
  release({ button: 0, screenX: 30, screenY: 30 });
  assert.deepStrictEqual(calls, ['wander']);
  assert.strictEqual(state.drag, null);

  calls.length = 0;
  state.drag = { ...initialDrag };
  release({ button: 0, screenX: 21, screenY: 30 });
  assert.deepStrictEqual(calls, ['tap', 'bubble', 'wander']);
});

test('渲染层：巡视先望后倾再迈步，近边减速并嗅，转身头→肩胯→尾', () => {
  const pet = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'pet.js'), 'utf-8');
  const sp = petFnBody(pet, 'startPatrol');
  assert.ok(sp.indexOf('walk-look') < sp.indexOf('walk-lean') && sp.indexOf('walk-lean') < sp.indexOf('stepTo'));
  assert.match(sp, /slowNear/);
  const edge = petFnBody(pet, 'patrolAtEdge');
  const order = ['sniff', 'turn-head', 'turn-body', 'turn-tail'].map((c) => edge.indexOf(c));
  assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), `order=${order}`);
});

test('主进程：纸箭头只在番茄休息或启动安顿后归还', () => {
  assert.match(SRC, /returnArrow\('startup'\)/);
  assert.match(SRC, /returnArrow\('pomo-break'\)/);
  assert.match(extractFunctionBody('returnArrow'), /shouldReturn/);
});

test('重做跑步失败要还原旧序列；启动时先找回孤儿帧再建窗', () => {
  const job = extractFunctionBody('startGenJob');
  assert.match(job, /const prevRunSeq = /, '清空前留底');
  assert.match(job, /shouldRestoreRunSeq\(state\.customGenRunSeq, prevRunSeq/);
  const ready = SRC.slice(SRC.indexOf('app.whenReady().then('));
  assert.ok(ready.indexOf('recoverOrphanFrames()') < ready.indexOf('createPetWindow()'), '首帧就要用上找回的帧');
  assert.ok(SRC.indexOf('function recoverOrphanFrames') > 0);
});
