import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { advanceWorld, assignSkill } from "../game/actions.js";
import { behaviorOf } from "../game/bot_behavior.js";
import { gameDay } from "../game/settings.js";
import { addBot, botHasSkill, createWorld, publicWorld, scheduleEvent, tileIndex, tilePoint, type World } from "../game/world.js";
import { FileWorldStore } from "../server/database/world_store.js";

test("four starter bots run independently and a lumberjack delivers wood",()=>{
  const world=createWorld();
  assert.equal(world.tiles.length,1600);
  assert.equal(world.bots.length,4);
  assert.deepEqual(world.bots.map(bot=>bot.skill),["lumberjack","farmer","builder","gatherer"]);
  advanceWorld(world,15_000);
  const deliveries=world.history.filter(entry=>entry.botId==="bot-1" && entry.text.startsWith("Delivered"));
  assert.ok(deliveries.some(entry=>entry.text==="Delivered 3 wood to the town hall."));
});

test("restoring during a trip reproduces the same world and history",()=>{
  const continuing=createWorld();
  advanceWorld(continuing,600);
  assert.ok(continuing.bots[0].movement);
  const restored=JSON.parse(JSON.stringify(continuing)) as World;
  advanceWorld(continuing,45_000);
  advanceWorld(restored,45_000);
  assert.deepEqual(restored,continuing);
});

test("a farmer returns to known colony fields and exposes its compost lesson after harvest", () => {
  const world = createWorld();
  // Keep the first crop and its original farmer in the same household.
  for (const bot of world.bots) behaviorOf(bot).nextPairingAt = gameDay;
  advanceWorld(world, 30_000);
  const farmer = world.bots.find(bot => bot.skill === "farmer")!;
  const pending = publicWorld(world).bots.find(bot => bot.id === farmer.id)!.compostLearning!;
  assert.equal(pending.healthyScore, 0);
  assert.equal(pending.depletedScore, 0);
  assert.equal(pending.pending.length, 1);
  assert.equal(pending.pending[0].fertilityBefore, 38);
  assert.equal(pending.lastLesson, undefined);

  // An older save can have a farmer that has forgotten every field.
  farmer.memory = [];
  advanceWorld(world, pending.pending[0].harvestAt + 40_000);
  const learned = publicWorld(world).bots.find(bot => bot.id === farmer.id)!.compostLearning!;
  assert.deepEqual(learned.lastLesson?.field, pending.pending[0].field);
  assert.equal(learned.lastLesson?.foodWithoutCompost, 1);
  assert.equal(learned.lastLesson?.foodWithCompost, 2);
  assert.equal(learned.lastLesson?.soilRecoveryCredit, 0.31);
  assert.equal(learned.lastLesson?.reward, 1.06);
  assert.ok(learned.depletedScore > learned.healthyScore);
});

test("stocked bots avoid emergency exploration, and scarcity triggers it", () => {
  const world = createWorld();
  // Keep all four bots on the town hall pantry for this shared-supply test.
  for (const bot of world.bots) behaviorOf(bot).nextPairingAt = gameDay;
  world.stock.food = 20;
  world.stock.wood = 12;
  world.tiles[tileIndex(24, 25)].building = "shelter";
  advanceWorld(world, 35_000);
  assert.ok(world.bots.every(bot => bot.action?.name !== "explore"));
  // The builder may now spend stocked wood on a communal school.

  world.stock.food = 0;
  for (const tile of world.tiles) if (tile.berries) tile.berries = 0;
  const gatherer = world.bots.find(bot => bot.skill === "gatherer")!;
  while (world.time < 60_000 && gatherer.task !== "Exploring for food") advanceWorld(world, world.time + 250);
  assert.equal(gatherer.task, "Exploring for food");
});

test("a harvest checkpoint keeps the food, learning and completed action together",async()=>{
  const folder=await mkdtemp(join(tmpdir(),"ecotone-save-test-"));
  const store=new FileWorldStore(join(folder,"world.json"));
  try {
    const world=createWorld();
    const farmer=world.bots.find(bot=>bot.skill==="farmer")!;
    const field=tileIndex(10,20);
    world.events=[];
    world.tiles[field].field={fertility:44,readyAt:100,plantedFertility:44};
    world.compostApplied[field]={botId:farmer.id,depletion:0.62,before:38,prediction:0};
    farmer.action={name:"tend field",target:field};
    scheduleEvent(world,100,{kind:"bot finishes work",botId:farmer.id});
    await store.save(world);

    // First path: work ran only in memory. Restore sees the pending harvest.
    advanceWorld(world,100);
    const restarted=await store.load();
    assert.equal(restarted.bots[1].food,0);
    assert.equal(restarted.events[0].due,100);
    advanceWorld(restarted,100);
    assert.deepEqual(restarted,world);

    // Second path: the checkpoint succeeded, so there is nothing to replay.
    await store.save(restarted);
    const finished=await store.load();
    const learned=finished.bots[1].compostWeights.bias;
    assert.ok(learned>0);
    advanceWorld(finished,100);
    assert.equal(finished.bots[1].food,2);
    assert.equal(finished.bots[1].compostWeights.bias,learned);
    assert.deepEqual(finished.bots[1].lastCompostLesson, world.bots[1].lastCompostLesson);
    assert.equal(finished.history.filter(entry=>entry.text.startsWith("Harvested")).length,1);
  } finally {await rm(folder,{recursive:true,force:true});}
});

test("retrying a skill assignment records it once and rejects conflicting reuse",()=>{
  const world=createWorld();
  assert.equal(assignSkill(world,"change-1","bot-1","farmer"),true);
  assert.equal(assignSkill(world,"change-1","bot-1","farmer"),true);
  assert.equal(assignSkill(world,"change-1","bot-1","builder"),false);
  assert.equal(world.bots[0].skill,"farmer");
  assert.equal(world.history.length,1);
});

test("a birth records both parents and inherited skills across a checkpoint", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ecotone-birth-test-"));
  const store = new FileWorldStore(join(folder, "world.json"));
  try {
    const world = createWorld();
    const [rowan, mina, tej, ira] = world.bots;
    rowan.adultAt = ira.adultAt = 2 * gameDay;
    mina.additionalSkills = ["lumberjack"];
    world.stock.food = 20;
    world.tiles[tileIndex(24, 25)].building = "shelter";
    world.events = [];
    mina.position = { x: 19, y: 22 };
    tej.position = tilePoint(world.hall);
    scheduleEvent(world, 1, { kind: "bot thinks", botId: mina.id });
    advanceWorld(world, 1);
    assert.equal(mina.action?.name, "propose family");
    assert.equal(world.births, 0);
    await store.save(world);

    const restored = await store.load();
    const arrival = restored.events[0].due;
    advanceWorld(restored, arrival);
    const child = restored.bots.at(-1)!;
    assert.deepEqual(child.birth, {
      parents: [{ id: mina.id, name: "Mina" }, { id: tej.id, name: "Tej" }],
      inheritedSkills: ["farmer", "builder", "lumberjack"],
    });
    assert.ok(botHasSkill(child, "farmer") && botHasSkill(child, "builder") && botHasSkill(child, "lumberjack"));
    assert.equal(publicWorld(restored).bots.at(-1)?.sex, child.sex);
    assert.equal(publicWorld(restored).bots.at(-1)?.lifeStage, "child");
    assert.equal(restored.history.filter(entry => entry.text.includes("Inherited skills")).length, 3);
    assert.deepEqual(restored.history.filter(entry => entry.text.includes("Inherited skills")).map(entry => entry.botId), [child.id, mina.id, tej.id]);
    assert.equal(child.behavior?.home, mina.behavior?.home ?? restored.bots[1].behavior?.home);
    assert.equal(child.behavior?.home, tileIndex(24, 25));

    await store.save(restored);
    const after = await store.load();
    advanceWorld(after, arrival);
    assert.deepEqual(after, restored);
    assert.equal(after.history.filter(entry => entry.text === "Asked Tej to start a family.").length, 1);
    assert.equal(after.birthDecisions?.[0]?.reviewAt, arrival + gameDay);
  } finally { await rm(folder, { recursive: true, force: true }); }
});

test("additional skills affect bot decisions and skill command retries stay idempotent", () => {
  const world = createWorld();
  const ira = world.bots[3];
  world.bots = [ira];
  assert.equal(assignSkill(world, "skills-1", ira.id, "gatherer", ["lumberjack", "farmer"]), true);
  assert.equal(assignSkill(world, "skills-1", ira.id, "gatherer", ["farmer", "lumberjack"]), true);
  assert.equal(assignSkill(world, "skills-1", ira.id, "gatherer", ["farmer"]), false);
  assert.equal(world.history.length, 1);
  assert.deepEqual(ira.additionalSkills, ["farmer", "lumberjack"]);
  advanceWorld(world, 20_000);
  assert.ok(world.history.some(entry => entry.botId === ira.id && entry.text === "Planted a field."));
});


test("farmers reserve separate jobs and keep those reservations across a restart", () => {
  const world = createWorld();
  const [first, second] = world.bots;
  world.bots = [first, second];
  const field = tileIndex(10, 20);
  const otherField = tileIndex(13, 20);
  for (const [index, tile] of world.tiles.entries()) {
    if (index !== field && index !== otherField) delete tile.field;
  }
  world.tiles[field].field = { fertility: 43, readyAt: 1 };
  world.tiles[otherField].field = { fertility: 43, readyAt: 1 };
  for (const bot of world.bots) {
    bot.skill = "farmer";
    bot.position = { x: 10, y: 22 };
  }
  world.events = [];
  scheduleEvent(world, 50, { kind: "bot thinks", botId: first.id });
  scheduleEvent(world, 100, { kind: "bot thinks", botId: second.id });
  advanceWorld(world, 50);
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(restored, 100);
  assert.equal(restored.bots[0].action?.target, field);
  assert.equal(restored.bots[1].action?.target, otherField);
  advanceWorld(restored, 10_000);
  assert.deepEqual(restored.history.filter(entry => entry.text.startsWith("Harvested")).map(entry => entry.botId), [first.id, second.id]);
});

test("soil recovers while fallow and a farmer leaves it alone while food is available", () => {
  const world = createWorld();
  const farmer = world.bots[1];
  world.bots = [farmer];
  world.stock.food = 3;
  const field = tileIndex(10, 20);
  for (const [index, tile] of world.tiles.entries()) if (index !== field) delete tile.field;
  world.tiles[field].field = { fertility: 38, fallowSince: 0 };
  world.events = [];
  scheduleEvent(world, 100, { kind: "bot thinks", botId: farmer.id });
  advanceWorld(world, 4 * 60_000);
  assert.equal(world.tiles[field].field?.readyAt, undefined);
  assert.equal(publicWorld(world).tiles[field].field?.fertility, 42);
  advanceWorld(world, 6 * 60_000);
  assert.ok(world.tiles[field].field?.readyAt);
  assert.equal(world.tiles[field].field?.plantedFertility, 43);
});

test("a deep-soil compost lesson can reward recovery without an extra yield unit", () => {
  const world = createWorld();
  const farmer = world.bots[1];
  world.bots = [farmer];
  const field = tileIndex(10, 20);
  world.tiles[field].field = { fertility: 16, readyAt: 100, plantedFertility: 16 };
  world.compostApplied[field] = { botId: farmer.id, depletion: 0.9, before: 10, prediction: 0 };
  farmer.action = { name: "tend field", target: field };
  world.events = [];
  scheduleEvent(world, 100, { kind: "bot finishes work", botId: farmer.id });
  advanceWorld(world, 100);
  assert.equal(farmer.lastCompostLesson?.foodWithoutCompost, 1);
  assert.equal(farmer.lastCompostLesson?.foodWithCompost, 1);
  assert.ok(Math.abs((farmer.lastCompostLesson?.soilRecoveryCredit ?? 0) - 0.30) < 1e-10);
  assert.ok(Math.abs((farmer.lastCompostLesson?.reward ?? 0) - 0.05) < 1e-10);
});

test("pairing skips a parent, half sibling, and grandparent even after the connecting parent dies", () => {
  const world = createWorld();
  const [grandpa, parent, otherParent, child] = world.bots;
  grandpa.sex = parent.sex = otherParent.sex = "male";
  child.sex = "female";
  const halfSibling = addBot(world, "Half sibling", "gatherer", "male", child.position, 1);
  const reference = (bot: typeof parent) => ({ id: bot.id, name: bot.name });
  parent.birth = { parents: [reference(grandpa), { id: "late-grandparent", name: "Late grandparent" }], inheritedSkills: [] };
  child.birth = { parents: [reference(parent), { id: "late-parent", name: "Late parent" }], inheritedSkills: [] };
  halfSibling.birth = { parents: [reference(parent), reference(otherParent)], inheritedSkills: [] };
  world.bots = [grandpa, parent, child, halfSibling];
  world.stock.food = 40;
  world.tiles[tileIndex(24, 25)].building = "shelter";
  world.events = [];
  for (const bot of world.bots) bot.position = tilePoint(world.hall);
  otherParent.position = tilePoint(world.hall);
  scheduleEvent(world, 1, { kind: "new day" });
  scheduleEvent(world, 1, { kind: "bot thinks", botId: child.id });
  scheduleEvent(world, 2, { kind: "old age", botId: parent.id });
  advanceWorld(world, 2);
  assert.equal(world.births, 0);
  assert.ok(child.grandparentIds?.includes(grandpa.id));
  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(restored, 1 + gameDay);
  assert.equal(restored.births, 0);
  restored.bots.push(otherParent);
  const resumedChild = restored.bots.find(bot => bot.id === child.id)!;
  delete resumedChild.action;
  delete resumedChild.movement;
  resumedChild.position = tilePoint(restored.hall);
  restored.events = [];
  scheduleEvent(restored, restored.time + 1, { kind: "bot thinks", botId: child.id });
  advanceWorld(restored, restored.time + 1);
  assert.equal(restored.births, 1);
  assert.deepEqual(restored.bots.at(-1)?.birth?.parents, [reference(child), reference(otherParent)]);
});


test("a bot chooses a trusted neighbor and the neighbor can decline", () => {
  const world = createWorld();
  const [other, proposer, preferred] = world.bots;
  other.sex = "male";
  world.bots = [other, proposer, preferred];
  for (const bot of world.bots) bot.position = tilePoint(world.hall);
  world.stock.food = 30;
  world.events = [];
  world.tiles[tileIndex(24, 25)].building = "shelter";
  behaviorOf(proposer).trust = { [preferred.id]: 40 };
  behaviorOf(preferred).values = { pairing: { Wait: { baseline: 3, situation: 0 } } };
  world.randomSeed = 90231;
  scheduleEvent(world, 1, { kind: "new day" });
  advanceWorld(world, 1);
  assert.equal(world.births, 0);
  assert.equal(world.history.length, 0);

  scheduleEvent(world, 2, { kind: "bot thinks", botId: proposer.id });
  advanceWorld(world, 2);
  assert.equal(world.births, 0);
  assert.equal(proposer.partnerId, undefined);
  assert.equal(preferred.partnerId, undefined);
  assert.ok((proposer.behavior?.nextPairingAt ?? 0) > world.time);
  assert.ok(world.history.some(entry => entry.botId === proposer.id && entry.text === "Asked Tej to start a family."));
  assert.ok(world.history.some(entry => entry.botId === preferred.id && entry.text.includes("to wait before raising a child")));
});


test("existing bots keep their ages when the 30-day lifespan is applied and saved", () => {
  const world = createWorld();
  const [rowan] = world.bots;
  const scheduledDeaths = world.events.filter(event => event.kind === "old age");
  const rowanDeath = scheduledDeaths.find(event => event.kind === "old age" && event.botId === rowan.id)!;
  assert.equal(rowanDeath.due, 28 * gameDay);
  delete world.lifespanDays;
  for (const event of scheduledDeaths) event.due -= 15 * gameDay;
  world.events = scheduledDeaths;
  const oldDeath = rowanDeath.due;
  advanceWorld(world, oldDeath);
  assert.equal(world.lifespanDays, 30);
  assert.ok(world.bots.includes(rowan));
  assert.equal(rowanDeath.due, oldDeath + 15 * gameDay);

  const restored = JSON.parse(JSON.stringify(world)) as World;
  advanceWorld(restored, rowanDeath.due);
  assert.equal(restored.bots.some(bot => bot.id === rowan.id), false);
  assert.equal(restored.history.filter(entry => entry.botId === rowan.id && entry.text === "Died of old age.").length, 1);
});
