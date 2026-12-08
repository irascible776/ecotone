import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceWorld } from '../game/actions.js';
import { behaviorOf } from '../game/bot_behavior.js';
import { compareCrossing, considerNewCrossing, noteDeliveryDetour } from '../game/construction_learning.js';
import { fishStock, fishingJobs } from '../game/fishing.js';
import { expireToolOrders, fulfillToolOrder, initializeEconomy, placeToolOrder, walletFor } from '../game/household_economy.js';
import { gameDay } from '../game/settings.js';
import { createWorld, publicWorld, scheduleEvent, tileIndex, tilePoint, type World } from '../game/world.js';

test('tool escrow, payment and ownership survive restart without paying twice', () => {
  const world = createWorld();
  const maker = tileIndex(24, 25);
  world.stock.wood = 4;
  const initial = initializeEconomy(world).treasury + walletFor(world, world.hall).coins;
  const order = placeToolOrder(world, world.hall, 'rod')!;
  assert.equal(placeToolOrder(world, world.hall, 'rod')?.id, order.id);
  assert.equal(walletFor(world, world.hall).coins, 5);
  assert.equal(world.stock.wood, 2);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  assert.equal(fulfillToolOrder(restored, order.id, maker)?.status, 'filled');
  assert.equal(fulfillToolOrder(restored, order.id, maker), undefined);
  assert.equal(walletFor(restored, maker).coins, 3);
  assert.equal(walletFor(restored, world.hall).tools.rod, 1);
  assert.equal(restored.economy!.treasury + Object.values(restored.economy!.wallets).reduce((sum, wallet) => sum + wallet.coins, 0), initial);
});

test('an unfilled order refunds reserved wood and coins once', () => {
  const world = createWorld();
  const buyer = world.hall;
  world.stock.wood = 4;
  assert.ok(placeToolOrder(world, buyer, 'plough'));
  world.time = 2 * gameDay;
  expireToolOrders(world);
  expireToolOrders(world);
  assert.equal(world.stock.wood, 4);
  assert.equal(walletFor(world, buyer).coins, 8);
  assert.equal(world.economy!.orders[0].status, 'canceled');
});

test('bait makes the same riverbank catch faster and spends only one bait', () => {
  for (const bait of [0,1]) {
    const world = createWorld();
    const bot = world.bots[3];
    world.bots = [bot];
    world.events = [];
    world.stock.food = 0;
    const wallet = walletFor(world, world.hall);
    wallet.tools.rod = 1;
    wallet.bait = bait;
    behaviorOf(bot).values = { bait: { 'Use bait': { baseline: 2, situation: 0 } } };
    const action = fishingJobs(world, bot)[0];
    assert.ok(action);
    bot.position = tilePoint(action.target);
    bot.action = action;
    scheduleEvent(world, 100, { kind: 'bot arrives', botId: bot.id });
    advanceWorld(world, 100);
    const due = world.events[0].due;
    assert.equal(due, 100 + (bait ? 4000 : 10000));
    assert.equal(wallet.bait, 0);
    advanceWorld(world, due);
    assert.equal(bot.food, 1);
    assert.equal(fishStock(world, action.stretch!), 5);
    assert.equal(bot.behavior?.lessons?.bait?.choice, bait ? 'Use bait' : 'Fish without bait');
  }
});

test('a builder discovers and tests a shorter crossing before spending household wood', () => {
  const world = createWorld();
  const builder = world.bots[2];
  world.bots = [builder];
  world.events = [];
  world.hall = tileIndex(13,22);
  world.stock = { food: 10, wood: 8, compost: 0 };
  world.tiles = world.tiles.map((_, index) => {
    const { x,y } = tilePoint(index);
    return { ground: x >= 18 && x <= 20 ? (y === 6 ? 'bridge' : 'river') : 'grass' };
  });
  const trip = { name: 'deliver supplies' as const, target: world.hall, origin: tileIndex(26,22), travelSteps: 45 };
  noteDeliveryDetour(world,builder,trip);
  assert.equal(considerNewCrossing(world,builder), undefined);
  noteDeliveryDetour(world,builder,trip);
  const action = considerNewCrossing(world,builder)!;
  assert.equal(action.name, 'build crossing');
  assert.ok(action.crossing);
  const checked = compareCrossing(world, action.crossing);
  assert.ok(checked && checked.before > checked.after);
  assert.equal(world.stock.wood, 8);
  assert.ok(action.crossing.span.every(index => world.tiles[index].ground === 'river'));
  builder.position = tilePoint(action.target);
  builder.action = action;
  scheduleEvent(world, 100, { kind: 'bot finishes work', botId: builder.id });
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(restored,100);
  const discovery = publicWorld(restored).bots[0].crossingDiscovery!;
  assert.equal(discovery.after, checked.after);
  assert.equal(restored.stock.wood, 8 - discovery.wood);
  assert.ok(action.crossing.span.every(index => restored.tiles[index].ground === 'bridge'));
});


test('simultaneous duplicate tool requests reserve supplies and write history once', () => {
  const world = createWorld();
  world.bots = world.bots.slice(0,2);
  world.events = [];
  world.stock.wood = 4;
  for (const bot of world.bots) {
    bot.position = tilePoint(world.hall);
    bot.action = { name: 'order tool', tool: 'rod', target: world.hall };
    scheduleEvent(world, 100, { kind: 'bot finishes work', botId: bot.id });
  }
  advanceWorld(world, 100);
  assert.equal(world.economy!.orders.length, 1);
  assert.equal(world.stock.wood, 2);
  assert.equal(walletFor(world, world.hall).coins, 5);
  assert.equal(world.history.filter(entry => entry.text.startsWith('Reserved wood and coins')).length, 1);
});
