// 亲密度：阶段、里程碑、陪伴天数（纯函数，主进程与控制台共用一份口径）
const STAGES = [
  { level: 0, key: 'new', name: '刚认识', tagline: '它还在悄悄打量你', min: 0 },
  { level: 1, key: 'familiar', name: '熟悉了', tagline: '会主动过来蹭蹭你', min: 10 },
  { level: 2, key: 'close', name: '亲密无间', tagline: '你走到哪它跟到哪', min: 30 },
  { level: 3, key: 'soulmate', name: '挚友', tagline: '你们已经离不开彼此', min: 70 }
];

// 等级经验：亲密度 + 喝水 + 番茄（与旧口径一致，只是搬到一处）
function expOf(stats) {
  const s = stats || {};
  return (s.intimacy || 0) + (s.waterDone || 0) * 2 + (s.pomodoroDone || 0) * 5;
}
function levelOf(stats) {
  return Math.floor(expOf(stats) / 20) + 1;
}
function levelProgress(stats) {
  const exp = expOf(stats);
  return { exp, level: levelOf(stats), pct: (exp % 20) / 20, toNext: 20 - (exp % 20) };
}

// 当前亲密度阶段
function stageOf(intimacy) {
  const v = Number.isFinite(Number(intimacy)) ? Math.max(0, Math.floor(Number(intimacy))) : 0;
  let i = 0;
  for (let k = 0; k < STAGES.length; k++) if (v >= STAGES[k].min) i = k;
  const cur = STAGES[i];
  const next = STAGES[i + 1] || null;
  return {
    level: cur.level,
    key: cur.key,
    name: cur.name,
    tagline: cur.tagline,
    value: v,
    next: next ? { key: next.key, name: next.name, need: next.min - v } : null
  };
}

// 一起待了几天（firstMetTs 缺失时按 0 天算，由主进程补齐）
function daysTogether(stats, now) {
  const s = stats || {};
  if (!s.firstMetTs) return 0;
  const t = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return Math.max(1, Math.floor((t - s.firstMetTs) / 86400000) + 1);
}

// 里程碑：每条都只看 stats，达成与否由数字决定（不额外存状态）
const MILESTONES = [
  { key: 'pet', label: '第一次摸摸它', goal: (s) => s.petCount || 0, total: 1 },
  { key: 'water', label: '第一次喂水', goal: (s) => s.waterDone || 0, total: 1 },
  { key: 'meal', label: '第一次喂猫粮', goal: (s) => s.mealDone || 0, total: 1 },
  { key: 'pomo', label: '第一次一起专注', goal: (s) => s.pomodoroDone || 0, total: 1 },
  { key: 'day3', label: '一起待满 3 天', goal: (s, now) => daysTogether(s, now), total: 3 },
  { key: 'day7', label: '一起待满 7 天', goal: (s, now) => daysTogether(s, now), total: 7 },
  { key: 'day30', label: '一起待满 30 天', goal: (s, now) => daysTogether(s, now), total: 30 },
  { key: 'stage1', label: '亲密度到「熟悉了」', goal: (s) => s.intimacy || 0, total: 10 },
  { key: 'stage2', label: '亲密度到「亲密无间」', goal: (s) => s.intimacy || 0, total: 30 },
  { key: 'stage3', label: '亲密度到「挚友」', goal: (s) => s.intimacy || 0, total: 70 }
];

function milestoneState(stats, now) {
  const s = stats || {};
  return MILESTONES.map((m) => {
    const cur = Math.max(0, Math.floor(Number(m.goal(s, now)) || 0));
    return {
      key: m.key,
      label: m.label,
      done: cur >= m.total,
      current: Math.min(cur, m.total),
      total: m.total,
      pct: Math.min(100, Math.round((cur / m.total) * 100))
    };
  });
}

function nextMilestone(stats, now) {
  const list = milestoneState(stats, now).filter((m) => !m.done);
  if (!list.length) return null;
  // 最接近达成的排前面
  list.sort((a, b) => (b.pct - a.pct) || (a.total - b.total));
  return list[0];
}

// 亲密度对自发行为的影响：越熟越常做「黏人」的事（蹭你、打招呼、呼噜），
// 越生疏越常自己待着（张望、发呆）。
const AFFINITY_BEHAVIORS = {
  rub: 1, greet: 1, sitlick: 1, belly: 1, tailwrap: 1, chatter: 1, purr: 1, follow: 1
};
const SOLO_BEHAVIORS = { walk: 1, look: 1, loaf: 1, yawn: 1, sniff: 1 };

// 阶段 → 黏人行为倍率（亲密度越高倍率越大）
function affinityMultiplier(stageLevel) {
  const l = Math.max(0, Math.min(3, Math.floor(Number(stageLevel) || 0)));
  return [0.6, 1, 1.5, 2.2][l];
}

// 给行为表套上亲密度权重
function applyAffinity(list, intimacy) {
  const mul = affinityMultiplier(stageOf(intimacy).level);
  return (list || []).map((b) => {
    let w = b.weight;
    if (AFFINITY_BEHAVIORS[b.name]) w *= mul;
    else if (SOLO_BEHAVIORS[b.name]) w *= (2 - mul) / 1.4;
    return w === b.weight ? b : { ...b, weight: w };
  });
}

// 摸它时的反应：随亲密度从「躲一下」到「黏上来」
const PET_REACTIONS = [
  { min: 0, lines: ['唔…别碰我', '哼，干嘛呀', '……先说好，我不是随便让摸的'] },
  { min: 10, lines: ['好吧…就摸一下下', '嗯…还行吧', '手别停哦'] },
  { min: 30, lines: ['呼噜呼噜…', '再摸一会儿嘛', '最喜欢你啦'] },
  { min: 70, lines: ['呼噜呼噜～你是我的', '今天也要黏着你', '摸吧，本喵准了'] }
];
function petReaction(intimacy) {
  const v = Math.max(0, Math.floor(Number(intimacy) || 0));
  let pick = PET_REACTIONS[0];
  for (const r of PET_REACTIONS) if (v >= r.min) pick = r;
  return pick.lines[Math.floor(Math.random() * pick.lines.length)];
}

// 里程碑达成时桌宠说的话
const MILESTONE_LINES = {
  pet: '你第一次摸我！我记住啦～',
  water: '你喂我喝水了，谢谢你～',
  meal: '第一顿是和你一起吃的！',
  pomo: '第一次一起专注，感觉很安心',
  day3: '我们一起待了 3 天啦～',
  day7: '一个星期了！你是我的老朋友了',
  day30: '一个月！我们的默契越来越好了',
  stage1: '我们现在算熟悉了吧？',
  stage2: '我最喜欢你啦！',
  stage3: '我们已经是挚友了对不对！'
};

module.exports = {
  STAGES, MILESTONES, AFFINITY_BEHAVIORS, SOLO_BEHAVIORS,
  stageOf, levelOf, levelProgress, expOf, daysTogether,
  milestoneState, nextMilestone, affinityMultiplier, applyAffinity, petReaction, MILESTONE_LINES
};
