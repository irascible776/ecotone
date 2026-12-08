import { botPantry } from '../game/household_stock.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceWorld } from '../game/actions.js';
import { behaviorOf } from '../game/bot_behavior.js';
import { planResourceSearch, planWiderFoodSearch } from '../game/bot_search.js';
import { gameDay, settings } from '../game/settings.js';
import { createWorld, publicWorld, scheduleEvent, tileIndex, tilePoint, type World } from '../game/world.js';

test('starters eat at different times and each keeps one meal per day across a save', () => {
  const world = createWorld();
  world.events = world.events.filter(event => event.kind === 'meal');
  const startMeals = world.events.map(event => event.due);
  assert.equal(new Set(startMeals).size, 4);
  for (const bot of world.bots) bot.position = tilePoint(world.hall);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(restored, gameDay);
  assert.equal(restored.stock.food, 4);
  assert.deepEqual(restored.events.map(event => event.due), startMeals.map(time => time + gameDay));
  assert.ok(publicWorld(restored).bots.every(bot => (bot.nextMealAt ?? 0) > gameDay));
});

test('a legacy save spreads identical meal deadlines once and retains each bot’s meal', () => {
  const world = createWorld();
  delete world.mealsStaggered;
  world.events = world.events.filter(event => event.kind === 'meal');
  for (const event of world.events) event.due = gameDay;
  advanceWorld(world, 0);
  assert.deepEqual(world.events.map(event => event.due), [gameDay, 1.25 * gameDay, 1.5 * gameDay, 1.75 * gameDay]);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(restored, 0);
  assert.deepEqual(restored.events, world.events);
});

test('an experienced builder completes the same work sooner while keeping the same cost', () => {
  function finishTime(xp: number) {
    const world = createWorld();
    const builder = world.bots[2];
    world.events = [];
    world.bots = [builder];
    world.stock.wood = 6;
    const target = tileIndex(24, 25);
    builder.position = tilePoint(target);
    builder.action = { name: 'build shelter', target };
    behaviorOf(builder).experience = { builder: xp };
    scheduleEvent(world, 100, { kind: 'bot arrives', botId: builder.id });
    advanceWorld(world, 100);
    const done = world.events[0].due;
    advanceWorld(world, done);
    assert.equal(world.tiles[target].building, 'shelter');
    assert.equal(world.stock.wood, 0);
    return done;
  }
  assert.equal(finishTime(0), 100 + settings.workMs);
  assert.equal(finishTime(20), 100 + Math.round(settings.workMs * 0.6));
});

test('bots spend safe downtime together, build trust, and can complete a companionship goal', () => {
  const world = createWorld();
  const [first, second] = world.bots;
  world.bots = [first, second];
  world.events = [];
  world.randomSeed = 90231;
  for (const bot of world.bots) {
    bot.skill = 'gatherer';
    bot.position = tilePoint(world.hall);
    const behavior = behaviorOf(bot);
    behavior.personality = { curiosity: 25, friendliness: 85, empathy: 70 };
    behavior.goalProgress = 2;
    behavior.values = { social: { Talk: { baseline: 1, situation: 0 } } };
  }
  scheduleEvent(world, 200, { kind: 'bot thinks', botId: first.id });
  scheduleEvent(world, 300, { kind: 'bot thinks', botId: second.id });
  advanceWorld(world, 1000);
  assert.equal(first.action?.name, 'talk');
  assert.equal(second.task, 'Spending time with a neighbor');
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(restored, 5000);
  for (const bot of restored.bots) {
    assert.equal(bot.behavior?.pride, 15);
    assert.equal(bot.behavior?.goalProgress, 3);
    assert.deepEqual(Object.values(bot.behavior?.trust ?? {}), [5]);
  }
});

test('an empty emergency route lowers its score and the next search tries another direction', () => {
  const world = createWorld();
  const bot = world.bots[3];
  world.bots = [bot];
  world.events = [];
  world.stock.food = 0;
  bot.position = tilePoint(world.hall);
  for (const tile of world.tiles) if (tile.berries !== undefined) tile.berries = 0;
  scheduleEvent(world, 100, { kind: 'bot thinks', botId: bot.id });
  advanceWorld(world, 100);
  const first = bot.action?.trial?.choice;
  assert.equal(first, 'Food west');
  advanceWorld(world, world.events[0].due);
  const lesson = bot.behavior?.lessons?.search;
  assert.equal(lesson?.reward, -0.30);
  assert.ok(lesson.after < lesson.before);
  assert.notEqual(planResourceSearch(world, bot, 'food')[0].trial?.choice, first);
});


test('an emergency search remembers a berry seen along the route and returns for it', () => {
  const world = createWorld();
  const bot = world.bots[3];
  world.bots = [bot];
  world.events = [];
  world.stock.food = 0;
  bot.position = tilePoint(world.hall);
  for (const tile of world.tiles) if (tile.berries !== undefined) tile.berries = 0;
  const bush = tileIndex(17, 20);
  world.tiles[bush].berries = 1;
  scheduleEvent(world, 100, { kind: 'bot thinks', botId: bot.id });
  advanceWorld(world, 100);
  assert.equal(bot.action?.trial?.choice, 'Food west');
  advanceWorld(world, world.events[0].due);
  assert.equal(bot.behavior?.lessons?.search?.reward, 0.65);
  assert.ok(bot.memory.includes(bush));
  advanceWorld(world, 25_000);
  assert.ok(world.history.some(entry => entry.botId === bot.id && entry.text.startsWith('Delivered 1 food')));
});

test('an empathetic bot may yield to a starving rival despite having more respect', () => {
  function contest(empathy: number) {
    const world = createWorld();
    world.randomSeed = 90231;
    const [first, hungry] = world.bots;
    world.bots = [first, hungry];
    world.events = [];
    world.stock.food = 8;
    const patch = tileIndex(9, 19);
    world.tiles[patch].berries = 1;
    Object.assign(behaviorOf(first), { personality: { curiosity: 40, friendliness: 26, empathy }, greed: 70, respect: 80 });
    behaviorOf(hungry).values = { claim: { Insist: { baseline: 2, situation: 0 } } };
    hungry.missedMeals = 2;
    for (const bot of world.bots) {
      bot.position = tilePoint(patch);
      bot.action = { name: 'gather berries', target: patch };
      scheduleEvent(world, 100, { kind: 'bot finishes work', botId: bot.id });
    }
    advanceWorld(world, 100);
    return { choice: first.behavior?.lessons?.claim?.choice, hungry: hungry.missedMeals };
  }
  assert.deepEqual(contest(0), { choice: 'Insist', hungry: 2 });
  assert.deepEqual(contest(100), { choice: 'Yield', hungry: 0 });
});

test('two empty food trips open a wider search that avoids those destinations across restart', () => {
  const world = createWorld();
  const bot = world.bots[3];
  world.bots = [bot];
  world.events = [];
  world.stock.food = 0;
  bot.missedMeals = 1;
  bot.position = tilePoint(world.hall);
  const empty = [tileIndex(14, 22), tileIndex(20, 16)];
  behaviorOf(bot).emptyFoodSearches = empty;
  for (const tile of world.tiles) if (tile.berries !== undefined) tile.berries = 0;

  const widerSearch = planWiderFoodSearch(world, bot);
  assert.ok(widerSearch);
  assert.equal(widerSearch.trial?.choice, 'Search farther');
  assert.ok(!empty.includes(widerSearch.target));
  const destination = tilePoint(widerSearch.target);
  assert.ok(Math.abs(destination.x - bot.position.x) + Math.abs(destination.y - bot.position.y) > 6);
  scheduleEvent(world, 1, { kind: 'bot thinks', botId: bot.id });
  advanceWorld(world, 1);
  assert.equal(bot.action?.target, widerSearch.target);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  const arrival = world.events[0].due;
  advanceWorld(world, arrival);
  advanceWorld(restored, arrival);
  assert.deepEqual(restored, world);
  assert.equal(bot.behavior?.lessons?.search?.choice, 'Search farther');
  assert.ok(bot.behavior?.emptyFoodSearches?.includes(widerSearch.target));
});

function askANeighborForFood() {
  const world = createWorld();
  const [neighbor,,, hungry] = world.bots;
  world.bots = [neighbor, hungry];
  world.events = [];
  world.stock.food = 0;
  hungry.missedMeals = 2;
  hungry.position = { x: 22, y: 23 };
  behaviorOf(hungry).emptyFoodSearches = [tileIndex(16, 23), tileIndex(27, 23)];
  behaviorOf(hungry).values = { search: { 'Ask for food': { baseline: 3, situation: 0 } } };
  const shelter = tileIndex(23, 24);
  world.tiles[shelter].building = 'shelter';
  behaviorOf(neighbor).home = shelter;
  neighbor.position = { x: 23, y: 25 };
  botPantry(world, neighbor).food = 3;
  for (const tile of world.tiles) if (tile.berries !== undefined) tile.berries = 0;
  world.randomSeed = 90231;
  scheduleEvent(world, 1, { kind: 'bot thinks', botId: hungry.id });
  return { world, hungry, neighbor };
}

test('a neighbor may share a pantry meal or decline the request', () => {
  const shared = askANeighborForFood();
  behaviorOf(shared.neighbor).values = { sharing: { 'Offer food': { baseline: 3, situation: 0 } } };
  advanceWorld(shared.world, 1);
  assert.equal(shared.hungry.action?.name, 'ask for food');
  const restored = JSON.parse(JSON.stringify(shared.world)) as World;
  const arrival = shared.world.events[0].due;
  advanceWorld(shared.world, arrival);
  advanceWorld(restored, arrival);
  assert.deepEqual(restored, shared.world);
  assert.equal(shared.hungry.missedMeals, 0);
  assert.equal(botPantry(shared.world, shared.neighbor).food, 2);
  assert.equal(shared.hungry.behavior?.lessons?.search?.choice, 'Ask for food');

  const declined = askANeighborForFood();
  behaviorOf(declined.neighbor).values = { sharing: { 'Keep food': { baseline: 3, situation: 0 } } };
  advanceWorld(declined.world, arrival);
  assert.equal(declined.hungry.missedMeals, 2);
  assert.equal(botPantry(declined.world, declined.neighbor).food, 3);
  assert.equal(declined.neighbor.behavior?.lessons?.sharing?.choice, 'Keep food');
  advanceWorld(declined.world, arrival + 250);
  assert.equal(declined.hungry.action?.trial?.choice, 'Search farther');
});
