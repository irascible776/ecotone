import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceWorld } from '../game/actions.js';
import { behaviorOf } from '../game/bot_behavior.js';
import { findRoute } from '../game/bot_movement.js';
import { householdFoodPlan } from '../game/household_food_plan.js';
import { initializeEconomy, placeToolOrder, walletFor } from '../game/household_economy.js';
import { stockForHome } from '../game/household_stock.js';
import { gameDay } from '../game/settings.js';
import { economyJob } from '../game/toolmaking.js';
import { createWorld, scheduleEvent, tileIndex, tilePoint, type World } from '../game/world.js';

function coastalHome(world: World) {
  const home = tileIndex(29,27);
  world.tiles[home] = { ground: 'grass', building: 'shelter' };
  return home;
}

test('a river household orders a rod and a producing inland farm orders a plough', () => {
  const world = createWorld();
  const [, farmer,, forager] = world.bots;
  world.bots = [farmer, forager];
  const coast = coastalHome(world);
  behaviorOf(forager).home = coast;
  world.stock = { food: 4, wood: 6, compost: 0 };
  Object.assign(stockForHome(world, coast), { food: 4, wood: 6 });
  const bench = tileIndex(20,23);
  world.tiles[bench].building = 'workshop';
  walletFor(world, world.hall).workshop = bench;
  assert.equal(householdFoodPlan(world, coast).kind, 'river');
  assert.equal(householdFoodPlan(world, world.hall).kind, 'farm');
  assert.equal(economyJob(world, farmer)?.tool, 'plough');
  assert.equal(economyJob(world, forager)?.tool, 'rod');
});

function coastalForager() {
  const world = createWorld();
  const bot = world.bots[3];
  world.bots = [bot];
  world.events = [];
  const home = coastalHome(world);
  behaviorOf(bot).home = home;
  bot.position = { x: 29, y: 28 };
  bot.missedMeals = 1;
  const wallet = walletFor(world, home);
  wallet.tools.rod = 1;
  wallet.triedRod = true;
  for (const tile of world.tiles) if (tile.berries !== undefined) tile.berries = 0;
  scheduleEvent(world, 100, { kind: 'bot thinks', botId: bot.id });
  return { world, bot, home, wallet };
}

test('a hungry coastal bot switches to fishing when berries run out and uses bait', () => {
  const { world, bot, home, wallet } = coastalForager();
  wallet.bait = 2;
  behaviorOf(bot).values = { bait: { 'Use bait': { baseline: 3, situation: 0 } } };
  advanceWorld(world, 40_000);
  assert.equal(bot.missedMeals, 0);
  assert.ok(stockForHome(world, home).food > 0);
  assert.ok(world.history.some(entry => entry.text === 'Caught a fish using bait.'));
});

test('a hungry coastal bot brings back berries before empty fish stocks recover', () => {
  const { world, bot, home } = coastalForager();
  const pools = initializeEconomy(world).fish;
  for (let stretch = 0; stretch < 7; stretch++) pools[stretch] = { stock: 0, updatedAt: 0 };
  world.tiles[tileIndex(29,29)].berries = 2;
  advanceWorld(world, 25_000);
  assert.equal(bot.missedMeals, 0);
  assert.equal(stockForHome(world, home).food, 1);
  assert.ok(bot.behavior?.foodDecision?.includes('berries'));
  assert.ok(world.history.every(entry => !entry.text.startsWith('Caught a fish')));
});

test('the death of the only maker triggers replacement training and a vacant bench fills a pending order', () => {
  const world = createWorld();
  const [maker,,, learner] = world.bots;
  world.bots = [maker, learner];
  world.events = [];
  const makerHome = coastalHome(world);
  behaviorOf(maker).home = makerHome;
  maker.skill = 'toolmaker';
  learner.position = tilePoint(world.hall);
  world.stock = { food: 9, wood: 3, compost: 0 };
  const school = tileIndex(21,22), bench = tileIndex(22,23);
  world.tiles[school].building = 'school';
  world.tiles[bench].building = 'workshop';
  walletFor(world, makerHome).workshop = bench;
  initializeEconomy(world).school = school;
  const order = placeToolOrder(world, world.hall, 'plough')!;
  scheduleEvent(world, 100, { kind: 'old age', botId: maker.id });
  scheduleEvent(world, 200, { kind: 'bot thinks', botId: learner.id });
  advanceWorld(world, 90_000);
  assert.ok(learner.additionalSkills?.includes('toolmaker') || learner.skill === 'toolmaker');
  assert.equal(order.status, 'filled');
  assert.equal(walletFor(world, world.hall).tools.plough, 1);
  assert.ok(world.history.some(entry => entry.text.includes('Used the vacant workshop')));
  assert.equal(world.tiles.filter(tile => tile.building === 'workshop').length, 1);
});

function repeatedCrossRiverDeliveries() {
  const world = createWorld();
  const [, peer, builder, gatherer] = world.bots;
  world.bots = [builder, gatherer, peer];
  // Keep every worker's home fixed while comparing delivery routes.
  for (const bot of world.bots) behaviorOf(bot).nextPairingAt = gameDay;
  world.hall = tileIndex(13,22);
  world.stock = { food: 4, wood: 8, compost: 0 };
  world.events = [];
  world.tiles = world.tiles.map((_, index) => {
    const { x,y } = tilePoint(index);
    return { ground: x >= 18 && x <= 20 ? (y === 6 ? 'bridge' : 'river') : 'grass' };
  });
  const spare = tileIndex(10,22), otherHome = tileIndex(9,23), school = tileIndex(12,21);
  world.tiles[spare].building = 'shelter';
  world.tiles[otherHome].building = 'shelter';
  world.tiles[school].building = 'school';
  initializeEconomy(world).school = school;
  peer.skill = 'toolmaker';
  behaviorOf(peer).home = otherHome;
  const grove = [tileIndex(26,22), tileIndex(26,23), tileIndex(26,24)];
  for (const tile of grove) world.tiles[tile].berries = 2;
  for (const bot of [builder, gatherer]) {
    bot.position = tilePoint(world.hall);
    bot.memory = [...grove];
    scheduleEvent(world, 100 + (bot === gatherer ? 400 : 0), { kind: 'bot thinks', botId: bot.id });
  }
  return { world, builder, grove };
}

test('ordinary bot turns solve a recurring delivery detour only in the invention-enabled replay', () => {
  const { world, builder, grove } = repeatedCrossRiverDeliveries();
  const control = JSON.parse(JSON.stringify(world)) as World;
  control.allowCrossingInvention = false;
  const startRoute = findRoute(control, tilePoint(grove[0]), control.hall)!.length;
  advanceWorld(world, 150_000);
  advanceWorld(control, 150_000);
  const built = world.crossingDiscoveries?.[builder.id];
  assert.ok(built);
  assert.equal(control.crossingDiscoveries?.[builder.id], undefined);
  assert.equal(findRoute(control, tilePoint(grove[0]), control.hall)?.length, startRoute);
  assert.ok(findRoute(world, tilePoint(grove[0]), world.hall)!.length < startRoute);
  assert.ok(world.history.filter(entry => entry.text.startsWith('Delivered 1 food')).length >= 2);
});


test('a hungry farmer harvests a ripe household crop before searching for unknown food', () => {
  const world = createWorld();
  const farmer = world.bots[1];
  world.bots = [farmer];
  world.events = [];
  world.stock.food = 0;
  farmer.missedMeals = 1;
  const field = tileIndex(10,20);
  farmer.position = { x: 10, y: 22 };
  world.tiles[field].field = { fertility: 80, plantedFertility: 80, readyAt: 1 };
  for (const tile of world.tiles) if (tile.berries !== undefined) tile.berries = 0;
  scheduleEvent(world, 100, { kind: 'bot thinks', botId: farmer.id });
  advanceWorld(world, 100);
  assert.equal(farmer.action?.name, 'tend field');
  assert.equal(farmer.action?.target, field);
  advanceWorld(world, 20_000);
  assert.equal(farmer.missedMeals, 0);
  assert.ok(world.history.some(entry => entry.text === 'Harvested 3 food.'));
});
