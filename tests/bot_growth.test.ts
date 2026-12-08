import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceWorld, assignSkill } from '../game/actions.js';
import { behaviorOf } from '../game/bot_behavior.js';
import { chooseNewbornPrimarySkill, reconsiderPrimarySkill } from '../game/bot_specialization.js';
import { gameDay } from '../game/settings.js';
import { botHasSkill, createWorld, publicWorld, scheduleEvent, tileIndex, tilePoint, type World } from '../game/world.js';

function putStockedBotsAtHall() {
  const world = createWorld();
  const scout = world.bots[3];
  const recipient = world.bots[0];
  recipient.name = 'Sprout';
  recipient.skill = 'gatherer';
  world.bots = [scout, recipient];
  world.events = [];
  world.stock.food = 8;
  world.stock.wood = 12;
  for (const bot of world.bots) bot.position = tilePoint(world.hall);
  return { world, scout, recipient };
}

test('a scout passes on a berry tip and learns when another bot finds food', () => {
  const { world, scout, recipient } = putStockedBotsAtHall();
  for (const tile of world.tiles) if (tile.berries !== undefined) tile.berries = 0;
  const bush = tileIndex(29, 22);
  world.tiles[bush].berries = 2;
  const scouting = behaviorOf(scout);
  scouting.personality = { curiosity: 70, friendliness: 70 };
  scouting.nextScoutAt = 0;
  scouting.scoutDirection = 1;
  behaviorOf(recipient).nextScoutAt = 90_000;
  scheduleEvent(world, 50, { kind: 'bot thinks', botId: scout.id });
  scheduleEvent(world, 7_000, { kind: 'bot thinks', botId: recipient.id });
  advanceWorld(world, 1_000);
  assert.equal(scout.action?.name, 'scout');
  assert.equal(publicWorld(world).bots[0].bubble?.kind, 'thought');
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(world, 6_000);
  assert.equal(publicWorld(world).bots[0].bubble?.kind, 'speech');
  assert.equal(behaviorOf(recipient).berryTip?.tile, bush);
  advanceWorld(world, 20_000);
  advanceWorld(restored, 20_000);
  assert.deepEqual(restored, world);
  assert.equal(behaviorOf(scout).lessons?.sharing?.reward, 0.65);
  assert.equal(behaviorOf(recipient).trust?.[scout.id], 8);
  assert.equal(world.tiles[bush].berries, 1);
});

test('a third practice session with a qualified mentor unlocks a usable skill', () => {
  const { world, scout: learner, recipient: mentor } = putStockedBotsAtHall();
  mentor.skill = 'farmer';
  behaviorOf(learner).experience = { farmer: 2 };
  scheduleEvent(world, 100, { kind: 'bot thinks', botId: learner.id });
  advanceWorld(world, 500);
  assert.equal(learner.action?.name, 'practice skill');
  assert.equal(behaviorOf(learner).experience?.farmer, 2);
  advanceWorld(world, 4_250);
  assert.ok(botHasSkill(learner, 'farmer'));
  assert.equal(behaviorOf(learner).experience?.farmer, 3);
  assert.ok(world.history.some(entry => entry.text.includes('Learned the farmer skill')));
});

test('a newborn favors understaffed work and a new specialization preserves inherited abilities', () => {
  const world = createWorld();
  const [rowan, mina, tej, ira] = world.bots;
  rowan.skill = tej.skill = 'farmer';
  assert.equal(chooseNewbornPrimarySkill(world, ['farmer', 'builder']), 'builder');
  assert.equal(chooseNewbornPrimarySkill(world, ['farmer']), 'gatherer');
  assert.equal(chooseNewbornPrimarySkill(world, []), 'gatherer');

  mina.additionalSkills = ['builder'];
  reconsiderPrimarySkill(world, mina);
  assert.equal(mina.skill, 'builder');
  assert.deepEqual(mina.additionalSkills, ['farmer']);
  assert.ok(world.history.some(entry => entry.text.includes('Switched primary work')));

  assert.ok(assignSkill(world, 'locked', tej.id, 'farmer', ['lumberjack']));
  reconsiderPrimarySkill(world, tej);
  assert.equal(tej.skill, 'farmer');
  assert.deepEqual(tej.additionalSkills, ['lumberjack']);
  // Older checkpoints still have the command receipt even before a dedicated flag existed.
  world.ownerCommands.legacy = { botId: ira.id, skill: 'farmer' };
  ira.skill = 'farmer';
  ira.additionalSkills = ['lumberjack'];
  reconsiderPrimarySkill(world, ira);
  assert.equal(ira.skill, 'farmer');
});

test('an apprentice prioritizes a scarce skill with a qualified available mentor', () => {
  const { world, scout: learner, recipient: mentor } = putStockedBotsAtHall();
  mentor.skill = 'farmer';
  mentor.additionalSkills = ['lumberjack'];
  scheduleEvent(world, 100, { kind: 'bot thinks', botId: learner.id });
  advanceWorld(world, 500);
  assert.equal(learner.action?.name, 'practice skill');
  assert.equal(learner.action?.skill, 'lumberjack');
});

test('shelter and pairing choices receive feedback after the colony uses the beds', () => {
  const world = createWorld();
  world.stock.food = 40;
  for (let day = 1; day <= 4 && !world.bots.some(bot => bot.birth); day++) {
    advanceWorld(world, day * gameDay + 100_000);
  }
  assert.ok(world.shelterDecisions || world.bots.some(bot => bot.behavior?.lessons?.shelter));
  const child = world.bots.find(bot => bot.birth);
  assert.ok(child);
  assert.equal(child.behavior?.home !== undefined, true);
  advanceWorld(world, world.time + 2 * gameDay);
  assert.ok(world.bots.some(bot => bot.behavior?.lessons?.pairing?.result.includes('supported the child')));
  assert.ok(world.bots.some(bot => bot.behavior?.lessons?.shelter?.reward === 0.65));
});
