const test = require('node:test');
const assert = require('node:assert');
const {
  stageOf, levelOf, levelProgress, daysTogether, milestoneState, nextMilestone,
  affinityMultiplier, applyAffinity, petReaction
} = require('../lib/intimacy');

test('亲密度阶段：门槛分明，跨阶段给出下一个目标', () => {
  assert.equal(stageOf(0).name, '刚认识');
  assert.equal(stageOf(9).name, '刚认识');
  assert.equal(stageOf(10).name, '熟悉了');
  assert.equal(stageOf(30).name, '亲密无间');
  assert.equal(stageOf(70).name, '挚友');
  assert.equal(stageOf(999).name, '挚友');
  assert.equal(stageOf(-5).name, '刚认识', '负数不能翻成别的阶段');
  assert.equal(stageOf('abc').name, '刚认识', '脏输入按 0 处理');
  const s = stageOf(15);
  assert.equal(s.next.name, '亲密无间');
  assert.equal(s.next.need, 15, '还差 15 点到下一阶段');
  assert.equal(stageOf(80).next, null, '最高阶段没有下一个');
});

test('等级口径：亲密度 + 喝水×2 + 番茄×5，每 20 点一级', () => {
  const stats = { intimacy: 10, waterDone: 3, pomodoroDone: 1 };
  assert.equal(levelOf(stats), 2);                 // 10 + 6 + 5 = 21 → Lv.2
  const p = levelProgress(stats);
  assert.equal(p.exp, 21);
  assert.equal(p.toNext, 19);
  assert.ok(p.pct > 0 && p.pct < 1);
});

test('陪伴天数：没有初见时间算 0 天，有则至少 1 天', () => {
  const now = Date.UTC(2026, 11, 1);
  assert.equal(daysTogether({}, now), 0);
  assert.equal(daysTogether({ firstMetTs: now }, now), 1);
  assert.equal(daysTogether({ firstMetTs: now - 2 * 86400000 }, now), 3);
  assert.equal(daysTogether({ firstMetTs: now + 5000 }, now), 1, '初见时间在未来也不报错');
});

test('里程碑：只由数字决定，达成/进度可查，最近的排最前', () => {
  const s = { petCount: 3, waterDone: 1, mealDone: 0, pomodoroDone: 0, intimacy: 12, firstMetTs: Date.now() - 86400000 };
  const list = milestoneState(s);
  const pet = list.find((m) => m.key === 'pet');
  const water = list.find((m) => m.key === 'water');
  const meal = list.find((m) => m.key === 'meal');
  assert.equal(pet.done, true, '摸过就算达成');
  assert.equal(water.done, true, '喂过水就算达成');
  assert.equal(meal.done, false, '还没喂饭');
  assert.equal(meal.current, 0);
  const next = nextMilestone(s);
  assert.ok(next && !next.done, '下一个里程碑应该是未完成的');
  assert.ok(next.pct >= 0 && next.pct <= 100);
});

test('亲密度影响自发行为：越熟越常黏人，越生疏越常自己待着', () => {
  const base = [{ name: 'rub', weight: 1 }, { name: 'walk', weight: 1 }, { name: 'look', weight: 1 }];
  const cold = applyAffinity(base, 0);
  const warm = applyAffinity(base, 70);
  const coldRub = cold.find((b) => b.name === 'rub').weight;
  const warmRub = warm.find((b) => b.name === 'rub').weight;
  assert.ok(warmRub > coldRub, '熟猫更常蹭你');
  const coldWalk = cold.find((b) => b.name === 'walk').weight;
  const warmWalk = warm.find((b) => b.name === 'walk').weight;
  assert.ok(coldWalk > warmWalk, '生疏时更常自己待着');
  assert.ok(affinityMultiplier(70) > affinityMultiplier(0));
});

test('摸它的反应随亲密度变化', () => {
  const cold = petReaction(0);
  const warm = petReaction(70);
  assert.ok(typeof cold === 'string' && cold.length > 0);
  assert.notEqual(cold, warm, '不同阶段应有不同反应');
});
