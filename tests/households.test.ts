import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceWorld } from '../game/actions.js';
import { behaviorOf } from '../game/bot_behavior.js';
import { canBuildShelterOn, homeDoor, homeForFamily, shelterDoor, vacantShelter } from '../game/bot_housing.js';
import { botPantry, prepareShelterGarden, stockForHome } from '../game/household_stock.js';
import { walletFor } from '../game/household_economy.js';
import { gameDay, settings } from '../game/settings.js';
import { createWorld, publicWorld, scheduleEvent, tileIndex, tilePoint, type World } from '../game/world.js';

function twoHomes() {
  const world = createWorld();
  const [first, second] = world.bots;
  world.bots = [first, second];
  world.events = [];
  for (const [bot, home] of [[first, tileIndex(24, 25)], [second, tileIndex(26, 28)]] as const) {
    world.tiles[home].building = 'shelter';
    behaviorOf(bot).home = home;
    bot.position = tilePoint(homeDoor(world, bot));
    prepareShelterGarden(world, home);
  }
  return { world, first, second };
}

test('a shelter feeds only its residents and its compost returns to its pantry', () => {
  const { world, first, second } = twoHomes();
  botPantry(world, first).food = 2;
  const oldHallFood = world.stock.food;
  const home = first.behavior!.home!;
  const field = world.tiles.findIndex(tile => tile.field?.home === home);
  world.tiles[field].field!.readyAt = 1;
  second.action = { name: 'tend field', target: field };
  scheduleEvent(world, 2, { kind: 'bot finishes work', botId: second.id });
  scheduleEvent(world, 3, { kind: 'meal', botId: first.id });
  scheduleEvent(world, 3, { kind: 'meal', botId: second.id });
  scheduleEvent(world, 4, { kind: 'compost ready', tile: field, home });
  advanceWorld(world, 4);
  assert.equal(world.stock.food, oldHallFood);
  assert.equal(botPantry(world, first).food, 1);
  assert.equal(botPantry(world, first).compost, 1);
  assert.equal(botPantry(world, second).compost, 0);
  assert.equal(second.missedMeals, 1);
  assert.equal(second.food, 0);
  assert.equal(world.tiles[field].field!.readyAt, 1);
});

test('a move from the town hall transfers food into the new family pantry and survives a restart', () => {
  const world = createWorld();
  const [, mother, father] = world.bots;
  world.bots = [mother, father];
  world.stock.food = 10;
  world.events = [];
  const shelter = tileIndex(24, 25);
  world.tiles[shelter].building = 'shelter';
  mother.position = father.position = tilePoint(world.hall);
  scheduleEvent(world, gameDay, { kind: 'bot thinks', botId: mother.id });
  advanceWorld(world, gameDay);
  assert.equal(world.births, 1);
  assert.equal(mother.partnerId, father.id);
  assert.equal(father.partnerId, mother.id);
  assert.equal(world.bots.at(-1)?.behavior?.home, shelter);
  assert.equal(world.stock.food, 4);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  const houses = publicWorld(restored).bots.map(bot => bot.household);
  assert.ok(houses.every(house => house?.stock.food === 6 && house.residents === 3));
  assert.equal(restored.tiles.filter(tile => tile.field?.home === shelter).length, 2);
});

test('switching an original save to household pantries conserves each resource once', () => {
  const { world, first, second } = twoHomes();
  delete world.households;
  world.stock = { food: 13, wood: 5, compost: 3 };
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(restored, 0);
  advanceWorld(restored, 0);
  assert.deepEqual(restored.stock, { food: 1, wood: 1, compost: 1 });
  for (const bot of [first, second]) assert.deepEqual(restored.households![bot.behavior!.home!], { food: 6, wood: 2, compost: 1 });
});

test('respect breaks a contested berry claim when both insist and only one berry is taken', () => {
  const { world, first, second } = twoHomes();
  world.randomSeed = 90231;
  const patch = tileIndex(9, 19);
  world.tiles[patch].berries = 1;
  for (const bot of world.bots) {
    bot.position = tilePoint(patch);
    bot.action = { name: 'gather berries', target: patch };
    behaviorOf(bot).values = { claim: { Insist: { baseline: 4, situation: 0 } } };
    scheduleEvent(world, 100, { kind: 'bot finishes work', botId: bot.id });
  }
  behaviorOf(second).respect = 20;
  advanceWorld(world, 100);
  assert.equal(first.food, 0);
  assert.equal(second.food, 1);
  assert.equal(world.tiles[patch].berries, 0);
  assert.equal(first.behavior?.lessons?.claim?.choice, 'Insist');
  assert.equal(second.behavior?.lessons?.claim?.choice, 'Insist');
  assert.equal(world.history.filter(entry => entry.text === 'Gathered a berry.').length, 1);
});


test('branch gatherers both collect when the tree can cover their claims', () => {
  const { world, first, second } = twoHomes();
  const tree = tileIndex(24, 17);
  world.tiles[tree].tree = 3;
  for (const bot of world.bots) {
    bot.position = tilePoint(tree);
    bot.action = { name: 'gather branches', target: tree };
    scheduleEvent(world, 100, { kind: 'bot finishes work', botId: bot.id });
  }
  advanceWorld(world, 100);
  assert.equal(first.wood, 1);
  assert.equal(second.wood, 1);
  assert.equal(world.tiles[tree].tree, 1);
  assert.equal(first.behavior?.lessons?.claim, undefined);
});


function prepareDistantNeighbors() {
  const world = createWorld();
  const [, host, guest] = world.bots;
  world.bots = [host, guest];
  world.events = [];
  // Every shelter is occupied. The host's home has room for both adults and a child.
  const shelter = tileIndex(26, 28);
  world.tiles[shelter].building = 'shelter';
  behaviorOf(host).home = shelter;
  host.position = tilePoint(homeDoor(world, host));
  guest.position = tilePoint(world.hall);
  behaviorOf(host).values = { social: { Visit: { baseline: 3, situation: 0 } } };
  behaviorOf(guest).values = { social: { Visit: { baseline: 3, situation: 0 } } };
  botPantry(world, host).food = 8;
  world.stock.food = 8;
  world.randomSeed = 90231;
  scheduleEvent(world, 1, { kind: 'bot thinks', botId: host.id });
  scheduleEvent(world, 2, { kind: 'bot thinks', botId: guest.id });
  return { world, host, guest, shelter };
}

test('two bots independently agree to visit and can use the host’s existing shelter after a restart', () => {
  const { world, host, guest, shelter } = prepareDistantNeighbors();
  advanceWorld(world, 2);
  assert.equal(host.behavior?.familyVisit?.guestId, guest.id);
  assert.equal(world.births, 0);
  assert.equal(guest.behavior?.home, undefined);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(world, 20_000);
  advanceWorld(restored, 20_000);
  assert.deepEqual(restored, world);
  assert.equal(world.births, 1);
  assert.equal(guest.behavior?.home, shelter);
  assert.equal(world.bots.at(-1)?.behavior?.home, shelter);
  assert.equal(botPantry(world, host).food, 8);
  assert.equal(world.stock.food, 8);
  assert.equal(world.history.filter(entry => entry.text.startsWith('Born to ')).length, 1);
});

test('the guest can decline the visit, or visit and still decline starting a family', () => {
  const declinedVisit = prepareDistantNeighbors();
  behaviorOf(declinedVisit.guest).values!.social!.Stay = { baseline: 6, situation: 0 };
  advanceWorld(declinedVisit.world, 50_000);
  assert.ok(declinedVisit.world.history.some(entry => entry.text.startsWith('Chose to wait before visiting')));
  assert.equal(declinedVisit.world.births, 0);
  assert.equal(declinedVisit.host.behavior?.familyVisit, undefined);

  const declinedFamily = prepareDistantNeighbors();
  behaviorOf(declinedFamily.guest).values!.pairing = { Wait: { baseline: 6, situation: 0 } };
  advanceWorld(declinedFamily.world, 20_000);
  assert.ok(declinedFamily.world.history.some(entry => entry.text.startsWith('Accepted Mina')));
  assert.ok(declinedFamily.world.history.some(entry => entry.text === 'Tej wanted to wait before raising a child.'));
  assert.equal(declinedFamily.world.births, 0);
  assert.equal(declinedFamily.guest.behavior?.home, undefined);
  assert.equal(declinedFamily.guest.partnerId, undefined);
  assert.equal(declinedFamily.world.stock.food, 8);
});


function aGrownChildAtHome() {
  const world = createWorld();
  const [, mother, father, child] = world.bots;
  world.bots = [mother, father, child];
  world.events = [];
  const home = tileIndex(24, 25);
  world.tiles[home].building = 'shelter';
  mother.partnerId = father.id;
  father.partnerId = mother.id;
  for (const bot of world.bots) {
    behaviorOf(bot).home = home;
    bot.position = tilePoint(homeDoor(world, bot));
  }
  child.birth = {
    parents: [{ id: mother.id, name: mother.name }, { id: father.id, name: father.name }],
    inheritedSkills: [],
  };
  behaviorOf(child).values = { shelter: { 'Move out': { baseline: 3, situation: 0 } } };
  world.randomSeed = 90231;
  botPantry(world, mother).food = 8;
  scheduleEvent(world, 1, { kind: 'bot thinks', botId: child.id });
  return { world, mother, father, child, home };
}

test('an adult can stay or move to a vacant shelter and free a bed for their parents', () => {
  const { world, mother, father, child } = aGrownChildAtHome();
  const spare = tileIndex(26, 28);
  world.tiles[spare].building = 'shelter';
  const staying = structuredClone(world);
  const stayHome = staying.bots.find(bot => bot.id === child.id)!;
  behaviorOf(stayHome).values!.shelter!['Stay home'] = { baseline: 6, situation: 0 };
  advanceWorld(staying, 1);
  assert.equal(stayHome.behavior?.home, mother.behavior?.home);
  assert.ok(staying.history.some(entry => entry.text === 'Chose to stay in my family home.'));

  assert.equal(homeForFamily(world, mother, father), undefined);
  advanceWorld(world, 1);
  assert.equal(child.action?.moveToHome, spare);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  const arrival = world.events[0].due;
  advanceWorld(world, arrival);
  advanceWorld(restored, arrival);
  assert.deepEqual(restored, world);
  assert.equal(child.behavior?.home, spare);
  assert.equal(botPantry(world, child).food, 2);
  assert.equal(botPantry(world, mother).food, 6);
  assert.equal(homeForFamily(world, mother, father)?.shelter, mother.behavior?.home);
  assert.equal(world.births, 0);
});

test('a willing builder can fulfill a move-out request beyond the preset lots, charging once', () => {
  const { world, father, child, home } = aGrownChildAtHome();
  const presetLots = [[24,25], [26,28], [19,27], [17,30], [25,32]].map(([x, y]) => tileIndex(x, y));
  for (const lot of presetLots) {
    if (lot !== home) world.tiles[lot].building = 'workshop';
  }
  behaviorOf(father).values = { shelter: { Build: { baseline: 3, situation: 0 } } };
  const stock = botPantry(world, father);
  stock.wood = 8;
  const wallet = walletFor(world, home);
  wallet.coins = 5;
  scheduleEvent(world, 2, { kind: 'bot thinks', botId: father.id });
  advanceWorld(world, 2);
  assert.equal(father.action?.moveOutFor, child.id);
  const lot = father.action!.target;
  assert.equal(presetLots.includes(lot), false);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  const builtAt = world.events.find(event => event.kind === 'bot arrives' && event.botId === father.id)!.due + settings.workMs;
  advanceWorld(world, builtAt);
  advanceWorld(restored, builtAt);
  assert.deepEqual(restored, world);
  assert.equal(world.tiles[lot].building, 'shelter');
  assert.equal(child.behavior?.moveOutRequest?.shelter, lot);
  assert.equal(stock.wood, 2);
  assert.equal(wallet.coins, 3);
  assert.equal(world.history.filter(entry => entry.text.startsWith('Built a shelter with')).length, 1);
  for (let i = 0; i < 20 && child.behavior?.home === home; i++) advanceWorld(world, world.time + 1000);
  assert.equal(child.behavior?.home, lot);
  assert.equal(stock.wood, 2);
  assert.equal(wallet.coins, 3);
});

function boxInShelterEntrance(world: World) {
  const home = tileIndex(26, 28);
  world.tiles[home].building = 'shelter';
  for (const [x, y] of [[25,29], [26,30], [27,29]]) world.tiles[tileIndex(x, y)].building = 'shelter';
  return home;
}

test('construction cannot seal the route to an existing entrance even when its door tile stays empty', () => {
  const world = createWorld();
  const home = tileIndex(26, 28);
  world.tiles[home].building = 'shelter';
  world.tiles[tileIndex(25, 29)].building = 'shelter';
  world.tiles[tileIndex(26, 30)].building = 'shelter';
  const lot = tileIndex(27, 29);
  const [, resident, builder] = world.bots;
  world.bots = [resident, builder];
  behaviorOf(resident).home = home;
  world.events = [];
  assert.equal(shelterDoor(world, home), tileIndex(26, 29));
  assert.equal(canBuildShelterOn(world, lot), false);
  assert.equal(canBuildShelterOn(world, tileIndex(29, 27)), true);
  builder.action = { name: 'build shelter', target: lot };
  world.stock.wood = 12;
  const wallet = walletFor(world, world.hall);
  const coinsBefore = wallet.coins;
  scheduleEvent(world, 1, { kind: 'bot finishes work', botId: builder.id });
  advanceWorld(world, 1);
  assert.equal(world.tiles[lot].building, undefined);
  assert.equal(world.stock.wood, 12);
  assert.equal(wallet.coins, coinsBefore);
});

test('housing uses a connected alternate entrance and excludes a sealed vacancy', () => {
  const world = createWorld();
  const home = boxInShelterEntrance(world);
  const alternate = tileIndex(25, 28);
  assert.equal(shelterDoor(world, home), alternate);

  const sealed = createWorld();
  boxInShelterEntrance(sealed);
  for (const [x,y] of [[25,28], [27,28], [26,27]]) sealed.tiles[tileIndex(x, y)].building = 'workshop';
  for (const [x,y] of [[25,29], [26,30], [27,29]]) sealed.tiles[tileIndex(x, y)].building = 'workshop';
  assert.equal(shelterDoor(sealed, home), undefined);
  assert.equal(vacantShelter(sealed), undefined);
  const [, mother, father] = sealed.bots;
  sealed.stock.food = 12;
  assert.equal(homeForFamily(sealed, mother, father), undefined);
  const next = tileIndex(15, 27);
  sealed.tiles[next].building = 'shelter';
  assert.equal(homeForFamily(sealed, mother, father)?.shelter, next);
});

test('a hungry bot can eat reachable berries when a stocked home is still sealed', () => {
  const world = createWorld();
  const bot = world.bots[3];
  world.bots = [bot];
  world.events = [];
  const home = boxInShelterEntrance(world);
  for (const [x,y] of [[25,28], [27,28], [26,27]]) world.tiles[tileIndex(x, y)].building = 'workshop';
  behaviorOf(bot).home = home;
  stockForHome(world, home).food = 8;
  bot.missedMeals = 1;
  bot.wood = 1;
  bot.position = { x: 29, y: 28 };
  const berry = tileIndex(30, 28);
  world.tiles[berry].berries = 1;
  bot.memory = [berry];
  scheduleEvent(world, 1, { kind: 'bot thinks', botId: bot.id });
  advanceWorld(world, 1);
  assert.equal(bot.action?.name, 'gather berries');
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(world, 2000);
  advanceWorld(restored, 2000);
  assert.deepEqual(restored, world);
  assert.equal(bot.missedMeals, 0);
  assert.equal(stockForHome(world, home).food, 8);
});
