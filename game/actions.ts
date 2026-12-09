import { householdFoodPlan } from "./household_food_plan.js";
import { finishFishing, fishingJobs, fishStock, forgetRiverbanks, nearestFishingBank, startFishing, turnBerryIntoBait } from "./fishing.js";
import { expireToolOrders, initializeEconomy, payBuildingFee, prices, walletFor } from "./household_economy.js";
import { economyJob, finishEconomyJob, needsToolWood } from "./toolmaking.js";
import { considerNewCrossing, finishCrossing, noteDeliveryDetour } from "./construction_learning.js";
import { chooseShelterRequestToBuild, chooseWhetherToMoveOut, finishMoveOut, requestedShelterNeedsWood, reserveFinishedShelter, residentWaitingForShelter } from "./bot_move_out.js";
import { chooseFamilyVisit, closeFamilyVisit, continueFamilyVisit } from "./bot_visits.js";
import { findNeighborsToAskAboutFamily, proposeFamilyOnArrival } from "./bot_pairing.js";
import { specialistSkills, type Skill, type SpecialistSkill } from "../shared/protocol.js";
import { behaviorOf, learnFromDecision, personalGoal, showBotBubble, showWorkResult } from "./bot_behavior.js";
import { rememberKnownGrandparents } from "./bot_family.js";
import { botPantry, canWorkField, foodTarget, homeId, migrateSharedSupplies, prepareShelterGarden, residentsOf, stockForHome } from "./household_stock.js";
import { currentFertility, productiveFertility } from "./soil.js";
import { canBuildShelterOn, findShelterLot, homeDoor, isNearFoodStorage, vacantShelter } from "./bot_housing.js";
import { askNeighborForFood, beginConversation, considerConversation, considerSharingFood, considerPractice, finishConversation, finishPractice, planFoodRequest } from "./bot_social.js";
import { reconsiderPrimarySkill } from "./bot_specialization.js";
import { considerScouting, finishBerryTip, finishScoutTrip, shareBerryDiscovery, workSuggestedByBerryTip } from "./bot_scouting.js";
import { staggerSavedMeals } from "./bot_meals.js";
import { recordSkillWork, workDuration } from "./bot_skills.js";
import { finishResourceSearch, planResourceSearch, planWiderFoodSearch, readyToWidenFoodSearch, rememberCurrentSurroundings, type SearchResource } from "./bot_search.js";
import { clearRouteCache, currentBotPosition, findRoute, reachableTiles, routeThroughReachableTiles } from "./bot_movement.js";
import { canTryFirstCompost, plantOrHarvestField } from "./compost_learning.js";
import { considerBuilding, finishFarmDecision, finishGatherDecision, rankFoodWork, recordBuiltShelter, reviewBuiltShelter, reviewPreviousBirths } from "./colony_choices.js";
import { resolveWildClaims } from "./resource_claims.js";
import { gameDay, settings } from "./settings.js";
import { addBotHistory, botHasSkill, colonyBedCount, createWorld, distance, nextRandom, scheduleEvent, shelterBuildLimit, shelterCount, tileIndex, tilePoint, updateSavedLifespan, type Action, type Bot, type BotAction, type ScheduledEvent, type SkillAssignment, type World } from "./world.js";

function workInFields(world: World, bot: Bot): { name: Action; target: number }[] {
  const reserved = new Set(world.bots.flatMap(other => other.action?.name === "tend field" ? [other.action.target] : []));
  const pantry = botPantry(world, bot);
  const foodForTwoDays = foodTarget(world, bot, 2);
  const fields: { target: number; priority: number; fertility: number }[] = [];
  for (let target = 0; target < world.tiles.length; target++) {
    const field = world.tiles[target].field;
    if (!field || !canWorkField(world, bot, target) || reserved.has(target)) continue;
    const fertility = currentFertility(field, world.time);
    if (field.readyAt !== undefined && field.readyAt <= world.time) {
      fields.push({ target, priority: 0, fertility });
      continue;
    }
    const needsRecovery = field.fallowSince !== undefined && fertility < productiveFertility;
    if (needsRecovery && pantry.food >= foodForTwoDays) continue;
    if (canTryFirstCompost(world, bot, target, field)) {
      fields.push({ target, priority: 1, fertility });
      continue;
    }
    if (field.readyAt === undefined && pantry.food < foodTarget(world, bot, 4)) fields.push({ target, priority: 2, fertility });
  }
  fields.sort((first, second) => first.priority - second.priority ||
    (first.priority === 2 ? second.fertility - first.fertility : 0) ||
    distance(bot.position, tilePoint(first.target)) - distance(bot.position, tilePoint(second.target)));
  return fields.map(({ target }) => ({ name: "tend field", target }));
}

function needsMoreShelter(world: World): boolean {
  return world.bots.length < settings.maximumBots &&
    vacantShelter(world) === undefined &&
    shelterCount(world) < shelterBuildLimit(world);
}

function availableWork(world: World, bot: Bot): BotAction[] {
  const pantry = botPantry(world, bot);
  if (!bot.missedMeals && (bot.food || bot.wood)) return [{name:"deliver supplies",target:homeDoor(world,bot)}];
  const nearby = [...bot.memory].sort((a,b)=>distance(bot.position,tilePoint(a))-distance(bot.position,tilePoint(b)));
  const pick = (name: Action, where: (tile: World["tiles"][number]) => boolean) =>
    nearby.filter(index=>where(world.tiles[index])).map(target=>({name,target}));
  const berries = pick("gather berries",tile=>Boolean(tile.berries));

  const home = homeId(world, bot);
  const wallet = walletFor(world, home);
  if (bot.missedMeals > 0) {
    const reachable = reachableTiles(world, bot.position);
    const start = tileIndex(bot.position.x, bot.position.y);
    const buy = economyJob(world, bot);
    const harvests = botHasSkill(bot, "farmer") ? workInFields(world, bot).filter(action =>
      (world.tiles[action.target].field?.readyAt ?? Infinity) <= world.time) : [];
    const foodChoices: BotAction[] = [...berries, ...fishingJobs(world, bot, false, reachable), ...harvests];
    if (pantry.food) foodChoices.unshift({ name: "deliver supplies", target: homeDoor(world, bot) });
    if (bot.food) foodChoices.unshift({ name: "eat carried food", target: start });
    if (buy) foodChoices.push(buy);
    return foodChoices.flatMap(action => {
      const route = routeThroughReachableTiles(reachable, start, action.target);
      if (!route) return [];
      const workMs = action.name === "fish" ? (wallet.bait ? 4000 : 10000) : settings.workMs;
      return [{ action, time: (route.length - 1) * settings.stepMs + workMs }];
    }).sort((first, second) => first.time - second.time).map(({ action }) => action);
  }
  const foodPlan = householdFoodPlan(world, home);
  const fish = fishingJobs(world, bot, foodPlan.kind === "river");
  const foodWork = pantry.food < foodTarget(world, bot, 3) ? berries : [];
  const work = [bot.skill, ...(bot.additionalSkills ?? [])].flatMap((skill): BotAction[] => {
    if (skill === "gatherer") return foodWork;
    if (skill === "fisher") return fish;
    if (skill === "lumberjack" && pantry.wood < settings.shelterCost * 2) {
      return pick("cut tree", tile => Boolean(tile.tree));
    }
    if (skill === "farmer") return workInFields(world, bot);
    if (skill === "builder") {
      const requested = chooseShelterRequestToBuild(world, bot);
      if (requested) return [requested];
      if (pantry.wood < settings.shelterCost || wallet.coins < prices.shelter || !needsMoreShelter(world)) return [];
      const target = findShelterLot(world, bot);
      const planned = target === undefined ? undefined : considerBuilding(world, bot, target);
      return planned ? [planned] : [];
    }
    return [];
  });
  const branchWork = (needsBuildingWood(world, bot) || needsToolWood(world, bot)) ? pick("gather branches", tile => Boolean(tile.tree)) : [];
  const basicFood = [...(botHasSkill(bot, "fisher") ? [] : fish), ...(bot.skill === "gatherer" ? [] : foodWork)];
  const extra = economyJob(world, bot);
  const essentialFood = pantry.food < foodTarget(world, bot, 1);
  if (essentialFood) return [...berries, ...fish, ...(extra?.name === "buy food" ? [extra] : []), ...work.filter(action => action.name === "tend field")];
  const crossing = considerNewCrossing(world, bot);
  if (crossing) return [crossing, ...work, ...basicFood];
  if (extra?.name === "craft tool") return [extra, ...work, ...basicFood];
  if (foodPlan.kind === "river" && fish.length > 0) {
    const baitTrip = !wallet.bait && pantry.food >= foodTarget(world, bot, 2) ? berries.slice(0, 1) : [];
    return [...baitTrip, ...fish, ...work.filter(action => action.name !== "fish"),
      ...basicFood.filter(action => action.name !== "fish"), ...(extra ? [extra] : []), ...branchWork];
  }
  return [...work, ...basicFood, ...(extra ? [extra] : []), ...branchWork];
}

function needsBuildingWood(world: World, bot: Bot): boolean {
  if (botPantry(world, bot).wood >= settings.shelterCost) return false;
  const residents = residentsOf(world, homeId(world, bot));
  if (residents.some(resident => botHasSkill(resident, "lumberjack"))) return false;
  return (botHasSkill(bot, "builder") && needsMoreShelter(world)) || requestedShelterNeedsWood(world, bot);
}

function exploreForResource(world: World, bot: Bot, resource: SearchResource): boolean {
  if (resource === "food" && readyToWidenFoodSearch(bot)) {
    const widerSearch = planWiderFoodSearch(world, bot);
    const request = planFoodRequest(world, bot, widerSearch !== undefined);
    if (request && startWalking(world, bot, request)) {
      bot.task = "Going to ask a neighbor for food";
      return true;
    }
    if (!widerSearch || !startWalking(world, bot, widerSearch)) return false;
    bot.task = "Searching farther for food";
    showBotBubble(bot, world.time, "thought", "I’ll search farther for food.");
    return true;
  }
  for (const action of planResourceSearch(world, bot, resource)) {
    if (!startWalking(world, bot, action)) continue;
    bot.task = "Exploring for " + resource;
    showBotBubble(bot, world.time, "thought", "I’ll look somewhere new for " + resource + ".");
    return true;
  }
  return false;
}

function waitingForWork(world: World, bot: Bot): string {
  if (bot.skill === "farmer" && world.tiles.some(tile => tile.field?.readyAt !== undefined)) return "Waiting for crops";
  if (bot.skill === "lumberjack" && botPantry(world, bot).wood >= settings.shelterCost * 2) return "Wood stock is full";
  if (bot.skill === "builder" && !needsMoreShelter(world)) return "Shelter space available";
  if (bot.skill === "builder" && needsMoreShelter(world) && botPantry(world, bot).wood < settings.shelterCost) return "Waiting for wood";
  if (bot.skill === "gatherer" && botPantry(world, bot).food >= foodTarget(world, bot, 3)) return "Food stock is sufficient";
  return bot.behavior?.home === undefined ? "Waiting at town hall" : "Waiting at home";
}

function chooseNextAction(world: World, bot: Bot): void {
  if (bot.action) return;
  rememberCurrentSurroundings(world, bot);
  const behavior = behaviorOf(bot);
  const currentTile = tileIndex(bot.position.x, bot.position.y);
  const home = homeDoor(world, bot);
  const atHall = currentTile === world.hall;
  const atHome = currentTile === home;
  if (atHall || atHome) shareBerryDiscovery(world, bot);
  considerSharingFood(world, bot);
  if (!bot.missedMeals) delete behavior.emptyFoodSearches;
  if ((atHall || atHome) && !bot.missedMeals && !bot.food && !bot.wood) reconsiderPrimarySkill(world, bot);
  const meal = world.events.find(event => event.kind === "meal" && event.botId === bot.id);
  if (!atHome && !bot.food && !bot.wood && botPantry(world, bot).food > 0 && meal &&
      meal.due - world.time < settings.scoutMealBufferMs && startWalking(world, bot, { name: "go home", target: home })) return;
  const activeVisit = continueFamilyVisit(world, bot);
  if (activeVisit === "waiting") return;
  if (activeVisit) {
    if (startWalking(world, bot, activeVisit)) return;
    closeFamilyVisit(world, activeVisit.name === "propose family" ? bot.id : activeVisit.companionId);
  }
  if (!meal || meal.due - world.time >= settings.scoutMealBufferMs) {
    for (const proposal of findNeighborsToAskAboutFamily(world, bot)) {
      if (startWalking(world, bot, proposal)) return;
    }
    const move = chooseWhetherToMoveOut(world, bot);
    if (move && startWalking(world, bot, move)) return;
    const visit = chooseFamilyVisit(world, bot);
    if (visit) {
      if (startWalking(world, bot, visit)) return;
      closeFamilyVisit(world, visit.companionId);
    }
  }
  const work = rankFoodWork(world, bot, availableWork(world, bot));
  if (behavior.waitTrial) {
    const waitedWhileNeeded = work.length > 0 || botPantry(world, bot).food < foodTarget(world, bot, 3);
    learnFromDecision(bot, behavior.waitTrial, waitedWhileNeeded ? -0.10 : 0.12,
      waitedWhileNeeded ? "Work became available during the break." : "A short break fit the colony’s needs.", world.time);
    delete behavior.waitTrial;
  }
  for (const action of work) {
    if (startWalking(world, bot, action)) return;
  }
  const tipWork = workSuggestedByBerryTip(world, bot);
  if (tipWork && startWalking(world, bot, tipWork)) return;
  if (bot.missedMeals || botPantry(world, bot).food < foodTarget(world, bot, 3)) {
    if (exploreForResource(world, bot, "food")) return;
  } else if (world.tiles.some(tile => Boolean(tile.tree)) &&
      ((botHasSkill(bot, "lumberjack") && botPantry(world, bot).wood < settings.shelterCost * 2) || needsBuildingWood(world, bot) || needsToolWood(world, bot))) {
    if (exploreForResource(world, bot, "wood")) return;
  } else if (atHome || atHall) {
    if ((behavior.chattingUntil ?? 0) > world.time) {
      bot.task = "Spending time with a neighbor";
      scheduleEvent(world, behavior.chattingUntil!, { kind: "bot thinks", botId: bot.id });
      return;
    }
    if ((behavior.teachingUntil ?? 0) > world.time) {
      bot.task = "Teaching a skill";
      scheduleEvent(world, behavior.teachingUntil!, { kind: "bot thinks", botId: bot.id });
      return;
    }
    if (personalGoal(behavior).kind === "company") {
      const conversation = considerConversation(world, bot);
      if (conversation && startWalking(world, bot, conversation)) return;
    }
    const practice = considerPractice(world, bot);
    if (practice && startWalking(world, bot, practice)) return;
    if (atHome) {
      for (const scout of considerScouting(world, bot)) {
        if (startWalking(world, bot, scout)) return;
      }
    }
    if (personalGoal(behavior).kind !== "company") {
      const conversation = considerConversation(world, bot);
      if (conversation && startWalking(world, bot, conversation)) return;
    }
  }
  if (!atHome && startWalking(world, bot, { name: home === world.hall ? "return to hall" : "go home", target: home })) return;
  bot.task = waitingForWork(world, bot);
  scheduleEvent(world, world.time + settings.idleMs, { kind: "bot thinks", botId: bot.id });
}

function startWalking(world: World, bot: Bot, action: BotAction): boolean {
  const route=findRoute(world,bot.position,action.target);
  if (!route || (action.name === "propose family" && route.length > 2 * settings.vision + 1)) return false;
  if (action.name === "deliver supplies" && route.length > 1 && (bot.food || bot.wood)) {
    action.origin = tileIndex(bot.position.x, bot.position.y);
    action.travelSteps = route.length - 1;
  }
  bot.action=action;
  if (action.name === "fish" || action.name === "gather berries" || action.name === "tend field" ||
      action.name === "buy food" || action.name === "order tool") describeFoodDecision(world, bot, action);
  bot.task=route.length>1 ? (action.name==="return to hall" ? "Returning to town hall" : "Heading out to " + action.name) : action.name;
  if (action.name === "deliver supplies") bot.task = route.length > 1 ? "Bringing supplies home" : "Unloading supplies at home";
  if (action.name === "go home") bot.task = "Walking back to my shelter";
  if (action.name === "move out") {
    bot.task = "Moving into my own shelter";
    showBotBubble(bot, world.time, "thought", "I’m ready for a home of my own.");
  }
  if (action.name === "visit town hall") bot.task = "Going to meet a neighbor at town hall";
  if (action.name === "propose family") bot.task = "Going to talk about starting a family";
  if (action.name === "talk") bot.task = "Catching up with a neighbor";
  if (action.name === "practice skill") bot.task = "Practicing " + action.skill;
  if (action.name === "scout") {
    bot.task = "Scouting for new resources";
    showBotBubble(bot, world.time, "thought", "I have time to look for new resources.");
  }
  if (action.name === "tend field") showBotBubble(bot, world.time, "thought", "I’ll tend the fields for food.");
  if (action.name === "build shelter") showBotBubble(bot, world.time, "thought", "We’re short on spare beds. I’ll build a shelter.");
  if (action.name === "gather berries") {
    showBotBubble(bot, world.time, "thought", behaviorOf(bot).berryTip?.tile === action.target ?
      "I’ll check the berry patch I heard about." : "I’ll gather from a berry patch I know.");
  }
  bot.movement=route.length>1 ? {path:route,startedAt:world.time,stepMs:settings.stepMs} : undefined;
  if (action.name === "cut tree") {
    addBotHistory(world, bot.id, "Chose a tree and headed to the grove.");
    showBotBubble(bot, world.time, "thought", "We’re using up our wood. I’ll cut a tree.");
  }
  scheduleEvent(world,world.time+(route.length-1)*settings.stepMs,{kind:"bot arrives",botId:bot.id});
  return true;
}

function describeFoodDecision(world: World, bot: Bot, action: BotAction): void {
  const home = homeId(world, bot);
  const plan = householdFoodPlan(world, home);
  const wallet = walletFor(world, home);
  const pantry = botPantry(world, bot);
  const nearestBank = nearestFishingBank(world, home);
  const localFishAreDepleted = nearestBank && fishStock(world, nearestBank.stretch) === 0;
  let note: string;
  switch (action.name) {
    case "order tool": note = `Ordering a ${action.tool}. ${plan.reason}`; break;
    case "fish": note = plan.kind === "river" ? plan.reason : "Fishing to refill a low pantry."; break;
    case "buy food": note = "Buying food because the household reserve is low."; break;
    case "tend field": note = localFishAreDepleted ? "Tending the garden while nearby fish recover." : "Tending the garden to keep food close to home."; break;
    default:
      if (wallet.tools.rod && localFishAreDepleted) note = "The nearby fish stock ran out. Picking berries instead.";
      else if (plan.kind === "river" && wallet.tools.rod && !bot.missedMeals && !wallet.bait && pantry.food >= foodTarget(world, bot, 2)) {
        note = "Looking for a berry to make bait.";
      } else if (plan.kind === "river" && wallet.tools.rod) note = "Using berries to supplement fishing.";
      else note = "Picking berries for food we can use right away.";
  }
  behaviorOf(bot).foodDecision = note;
}

function arriveAtDestination(world: World, bot: Bot): void {
  if (!bot.action) return;
  if (bot.movement) {
    const path=bot.movement.path;
    const blockedAt=path.slice(1).findIndex(point=>world.tiles[tileIndex(point.x,point.y)].building);
    if (blockedAt>=0) {
      bot.position=path[blockedAt];
      delete bot.movement;
      finishBotTurn(world,bot);
      return;
    }
  }
  const route = bot.movement?.path;
  bot.position=tilePoint(bot.action.target);
  delete bot.movement;
  if (bot.action.name === "scout" && bot.action.trial) {
    finishScoutTrip(world, bot, bot.action.trial);
    finishBotTurn(world, bot);
    return;
  }
  if (bot.action.name==="explore") {
    finishResourceSearch(world, bot, bot.action, route ?? [bot.position]);
    finishBotTurn(world,bot);
    return;
  }
  if (bot.action.name === "ask for food") {
    askNeighborForFood(world, bot, bot.action);
    finishBotTurn(world, bot);
    return;
  }
  if (bot.action.name === "propose family") {
    if (bot.behavior?.familyVisit?.guestId === bot.action.companionId) closeFamilyVisit(world, bot.id);
    proposeFamilyOnArrival(world, bot, bot.action);
    finishBotTurn(world, bot);
    return;
  }
  if (bot.action.name === "talk" && !beginConversation(world, bot, bot.action)) { finishBotTurn(world, bot); return; }
  if (bot.action.name === "move out") {
    finishMoveOut(world, bot, bot.action.moveToHome);
    finishBotTurn(world, bot);
    return;
  }
  if (bot.action.name === "go home" || bot.action.name === "visit town hall") { finishBotTurn(world, bot); return; }
  if (bot.action.name !== "practice skill" && bot.action.name !== "talk") bot.task=bot.action.name==="cut tree" ? "Chopping wood" : bot.action.name;
  const duration = bot.action.name === "fish" ? startFishing(world, bot, bot.action) : workDuration(bot, bot.action);
  if (duration === undefined) { finishBotTurn(world, bot); return; }
  scheduleEvent(world,world.time+duration,{kind:"bot finishes work",botId:bot.id});
}

function finishBotTurn(world: World, bot: Bot): void {
  delete bot.action;
  bot.task="Looking for work";
  scheduleEvent(world,world.time+250,{kind:"bot thinks",botId:bot.id});
}

function deliverResources(world: World, bot: Bot): void {
  // A bot may have moved while traveling. Reroute its delivery to the current home.
  if (tileIndex(bot.position.x, bot.position.y) !== homeDoor(world, bot)) return;
  const {wood,food}=bot;
  if (wood || food) noteDeliveryDetour(world, bot, bot.action);
  const pantry=botPantry(world, bot);
  pantry.wood+=wood;
  pantry.food+=food;
  const destination = homeId(world, bot) === world.hall ? "the town hall" : "my household";
  bot.wood=0;
  bot.food=0;
  if (wood) addBotHistory(world,bot.id,"Delivered " + wood + " wood to " + destination + ".");
  if (food) addBotHistory(world,bot.id,"Delivered " + food + " food to " + destination + ".");
  if (bot.missedMeals && pantry.food) {
    pantry.food--;
    bot.missedMeals=0;
    addBotHistory(world,bot.id,"Ate at " + destination + ".");
  }
}

function finishScheduledWork(world: World, bot: Bot): void {
  if (!bot.action) return;
  const {name,target,trial}=bot.action;
  const tile=world.tiles[target];
  if (name==="cut tree" && botHasSkill(bot, "lumberjack") && tile.tree) {
    const wood=tile.tree;
    tile.tree=0;
    bot.wood+=wood;
    recordSkillWork(bot, "lumberjack");
    showWorkResult(bot, world.time, "wood", tilePoint(target), "Collected " + wood + " wood");
    addBotHistory(world,bot.id,"Chopped " + wood + " wood.");
  }
  if (name === "gather branches" && tile.tree) {
    tile.tree--;
    bot.wood++;
    showWorkResult(bot, world.time, "wood", tilePoint(target), "Collected a branch");
    addBotHistory(world, bot.id, "Collected a branch for shelter work.");
  }
  if (name === "fish") finishFishing(world, bot, bot.action);
  if (name === "build crossing") finishCrossing(world, bot, bot.action.crossing);
  if (finishEconomyJob(world, bot, bot.action) && (name === "build school" || name === "build workshop") && tile.building) {
    forgetRiverbanks(world);
    rerouteBotsAroundBuilding(world, target);
  }
  if (name === "talk") finishConversation(world, bot, bot.action);
  if (name === "practice skill") finishPractice(world, bot, bot.action);
  if (name === "gather berries") {
    finishBerryTip(world, bot, target, Boolean(tile.berries));
    finishGatherDecision(world, bot, trial, Boolean(tile.berries));
  }
  if (name==="gather berries" && tile.berries) {
    if (tile.berries===2) scheduleEvent(world,world.time+settings.berriesRegrowMs,{kind:"berries regrow",tile:target});
    tile.berries--;
    if (bot.missedMeals) {
      bot.missedMeals=0;
      showWorkResult(bot, world.time, "berries", tilePoint(target), "Picked and ate a berry");
      addBotHistory(world,bot.id,"Ate a gathered berry.");
    } else if (!turnBerryIntoBait(world, bot)) {
      bot.food++;
      showWorkResult(bot, world.time, "berries", tilePoint(target), "Picked a berry");
      addBotHistory(world,bot.id,"Gathered a berry.");
    }
  }
  if (name === "tend field" && tile.field) {
    const previousReadyAt = tile.field.readyAt;
    const previousFood = bot.food;
    plantOrHarvestField(world, bot, target, tile.field);
    finishFarmDecision(world, bot, target, trial, previousReadyAt, bot.food - previousFood);
    if (tile.field.readyAt !== previousReadyAt) recordSkillWork(bot, "farmer");
  }
  if (name === "eat carried food" && bot.food > 0 && bot.missedMeals) {
    bot.food--;
    bot.missedMeals = 0;
    addBotHistory(world, bot.id, "Ate food I was carrying.");
  }
  if (name === "build shelter") finishBuildingShelter(world, bot, bot.action);
  if (name === "return to hall" || name === "deliver supplies") deliverResources(world,bot);
  finishBotTurn(world,bot);
}

function finishBuildingShelter(world: World, builder: Bot, action: BotAction): void {
  const { target, trial, moveOutFor } = action;
  if (!botHasSkill(builder, "builder") || !canBuildShelterOn(world, target)) return;
  const resident = moveOutFor ? residentWaitingForShelter(world, moveOutFor) : undefined;
  if (moveOutFor ? !resident : !needsMoreShelter(world)) return;
  const payer = resident ?? builder;
  const stock = botPantry(world, payer);
  if (stock.wood < settings.shelterCost || !payBuildingFee(world, payer, prices.shelter)) return;
  const previousBeds = colonyBedCount(world);
  stock.wood -= settings.shelterCost;
  world.tiles[target].building = "shelter";
  clearRouteCache(world);
  if (resident) reserveFinishedShelter(world, resident, target);
  recordBuiltShelter(world, builder, target, trial, previousBeds);
  recordSkillWork(builder, "builder");
  prepareShelterGarden(world, target);
  forgetRiverbanks(world);
  rerouteBotsAroundBuilding(world, target);
  addBotHistory(world, builder.id, "Built a shelter with " + settings.shelterCapacity + " beds.");
}

function rerouteBotsAroundBuilding(world: World, building: number): void {
  for (const bot of world.bots) {
    const plan=bot.movement;
    if (!plan) continue;
    const reached=Math.max(0,Math.floor((world.time-plan.startedAt)/plan.stepMs));
    const blocked=plan.path.slice(reached+1).some(point=>tileIndex(point.x,point.y)===building);
    if (!blocked) continue;
    bot.position=currentBotPosition(bot.position,plan,world.time);
    delete bot.movement;
    world.events=world.events.filter(event=>event.kind!=="bot arrives"||event.botId!==bot.id);
    finishBotTurn(world,bot);
  }
}

function feedBot(world: World, bot: Bot): void {
  const nearFood = isNearFoodStorage(world, bot, currentBotPosition(bot.position, bot.movement, world.time));
  if (bot.food>0) { bot.food--; bot.missedMeals=0; }
  else if (nearFood && botPantry(world, bot).food > 0) { botPantry(world, bot).food--; bot.missedMeals=0; }
  else { bot.missedMeals++; }
  if (bot.missedMeals>=settings.missedMealsBeforeDeath) {
    removeBot(world,bot,"Died after three game days without food.");
    return;
  }
  scheduleEvent(world,world.time+gameDay,{kind:"meal",botId:bot.id});
}

function removeBot(world: World, bot: Bot, note: string): void {
  addBotHistory(world,bot.id,note);
  rememberKnownGrandparents(world);
  world.bots=world.bots.filter(candidate=>candidate!==bot);
  for (const survivor of world.bots) if (survivor.partnerId === bot.id) delete survivor.partnerId;
  if (world.bots.length===0) {
    const fresh=createWorld(world.id);
    const time=world.time;
    fresh.time=time;
    fresh.events=fresh.events.map(event=>({...event,due:event.due+time,sequence:event.sequence+world.nextSequence}));
    fresh.nextSequence+=world.nextSequence;
    fresh.bots.forEach(b=>{b.id="bot-"+world.nextBotId++;b.adultAt+=time;});
    // Replace seeded bot references with the new IDs while keeping the same world ID.
    for (const event of fresh.events) if ("botId" in event) event.botId=fresh.bots[Number(event.botId.slice(4))-1].id;
    fresh.nextBotId=world.nextBotId;
    fresh.nextHistoryId=world.nextHistoryId;
    fresh.history=world.history;
    fresh.ownerCommands=world.ownerCommands;
    fresh.allowCrossingInvention=world.allowCrossingInvention;
    delete world.economy;
    delete world.deliveryDetours;
    delete world.crossingDiscoveries;
    fresh.revision=world.revision;
    Object.assign(world,fresh);
  }
}

function reclaimAbandonedShelters(world: World): void {
  const tracker = (world.vacantShelterSince ??= {});
  const reserved = new Set(world.bots.flatMap(bot => [
    bot.action?.moveToHome,
    bot.behavior?.moveOutRequest && bot.behavior.moveOutRequest.until > world.time ? bot.behavior.moveOutRequest.shelter : undefined,
  ]).filter((tile): tile is number => tile !== undefined));
  let remainingEmpty = 0;
  const matureEmpty: number[] = [];
  for (let home = 0; home < world.tiles.length; home++) {
    const tile = world.tiles[home];
    if (tile.building !== "shelter") {
      delete tracker[home];
      continue;
    }
    const isEmpty = residentsOf(world, home).length === 0 && !reserved.has(home) &&
      !world.shelterDecisions?.[home] &&
      !world.economy?.orders.some(order => order.buyer === home && order.status === "pending");
    if (!isEmpty) {
      delete tracker[home];
      continue;
    }
    remainingEmpty++;
    const since = (tracker[home] ??= world.time);
    if (world.time - since >= 2 * gameDay) matureEmpty.push(home);
  }
  let totalShelters = shelterCount(world);
  const desiredEmpty = world.bots.length >= settings.maximumBots ? 0 : 1;
  const maxShelters = shelterBuildLimit(world);
  let changed = false;
  for (const home of matureEmpty) {
    const excessVacant = remainingEmpty > desiredEmpty;
    const overShelterLimit = totalShelters > maxShelters;
    if (!excessVacant && !overShelterLimit) break;

    // Recycle long-empty excess shelter back into town hall supplies and clear land for forest regrowth.
    const tile = world.tiles[home];
    const pantry = world.households?.[home];
    if (pantry) {
      world.stock.food += pantry.food;
      world.stock.wood += pantry.wood;
      world.stock.compost += pantry.compost;
      delete world.households![home];
    }
    const hallWallet = walletFor(world, world.hall);
    const oldWallet = world.economy?.wallets[home];
    if (oldWallet) {
      hallWallet.coins += oldWallet.coins;
      hallWallet.bait += oldWallet.bait;
      delete world.economy!.wallets[home];
    }
    world.stock.wood += Math.floor(settings.shelterCost / 2);
    delete tile.building;
    delete tracker[home];
    for (const plot of world.tiles) {
      if (plot.field?.home !== home) continue;
      if (plot.field.readyAt === undefined) delete plot.field;
      else delete plot.field.home;
    }
    remainingEmpty--;
    totalShelters--;
    changed = true;
  }
  if (changed) {
    clearRouteCache(world);
    forgetRiverbanks(world);
  }
}

function runNewDay(world: World): void {
  expireToolOrders(world);
  rememberKnownGrandparents(world);
  reviewPreviousBirths(world);
  reclaimAbandonedShelters(world);
  scheduleEvent(world,world.time+gameDay,{kind:"new day"});
}

function growTrees(world: World): void {
  let wanted=Math.min(4,settings.treeCap-world.tiles.filter(tile=>tile.tree).length);
  for (let attempts=0;attempts<220 && wanted>0;attempts++) {
    const x=1+Math.floor(nextRandom(world)*38), y=2+Math.floor(nextRandom(world)*36);
    const tile=world.tiles[tileIndex(x,y)];
    if (tile.ground==="grass" && !tile.tree && !tile.building && !tile.field && tile.berries===undefined) {
      tile.tree=3;
      wanted--;
    }
  }
  scheduleEvent(world,world.time+settings.treeRegrowMs,{kind:"new trees"});
}

function handleWorldEvent(world: World, event: ScheduledEvent): void {
  if (event.kind === "review birth") { reviewPreviousBirths(world); return; }
  if (event.kind === "review shelter") { reviewBuiltShelter(world, event.tile); return; }
  if (event.kind==="new day") { runNewDay(world); return; }
  if (event.kind==="new trees") { growTrees(world); return; }
  if (event.kind==="compost ready") { stockForHome(world, event.home ?? world.tiles[event.tile].field?.home ?? world.hall).compost++; return; }
  if (event.kind==="berries regrow") {
    const tile=world.tiles[event.tile];
    if (tile.berries!==undefined && tile.berries<2) {
      tile.berries++;
      if (tile.berries<2) scheduleEvent(world,world.time+settings.berriesRegrowMs,{kind:"berries regrow",tile:event.tile});
    }
    return;
  }
  if (!("botId" in event)) return;
  const bot=world.bots.find(candidate=>candidate.id===event.botId);
  if (!bot) return;
  if (event.kind==="bot thinks") chooseNextAction(world,bot);
  if (event.kind==="bot arrives") arriveAtDestination(world,bot);
  if (event.kind === "bot finishes work") {
    for (const claim of resolveWildClaims(world, bot)) {
      if (claim.collects) finishScheduledWork(world, claim.bot);
      else finishBotTurn(world, claim.bot);
    }
  }
  if (event.kind==="meal") feedBot(world,bot);
  if (event.kind==="old age") removeBot(world,bot,"Died of old age.");
}

export function advanceWorld(world: World, time: number, stepLimit = 100000): number {
  updateSavedLifespan(world);
  migrateSharedSupplies(world);
  staggerSavedMeals(world);
  initializeEconomy(world);
  let steps=0;
  while (world.events[0]?.due<=time && steps<stepLimit) {
    const event=world.events.shift()!;
    world.time=Math.max(world.time,event.due);
    handleWorldEvent(world,event);
    world.revision++;
    steps++;
  }
  if (!(world.events[0]?.due<=time)) world.time=Math.max(world.time,time);
  return steps;
}

function orderAdditionalSkills(skill: Skill, additionalSkills: readonly SpecialistSkill[]): SpecialistSkill[] {
  return specialistSkills.filter(extra => extra !== skill && additionalSkills.includes(extra));
}

export function matchesSkillAssignment(previous: SkillAssignment, botId: string, skill: Skill, additionalSkills?: SpecialistSkill[]): boolean {
  const requested = additionalSkills && orderAdditionalSkills(skill, additionalSkills);
  return previous.botId === botId && previous.skill === skill && previous.additionalSkills?.join(",") === requested?.join(",");
}

export function assignSkill(world: World, requestId: string, botId: string, skill: Skill, additionalSkills?: SpecialistSkill[]): boolean {
  const previous=world.ownerCommands[requestId];
  if (previous) return matchesSkillAssignment(previous, botId, skill, additionalSkills);
  const bot=world.bots.find(candidate=>candidate.id===botId);
  if (!bot || ((skill === "toolmaker" || additionalSkills?.includes("toolmaker")) && !botHasSkill(bot, "toolmaker") && (bot.behavior?.experience?.toolmaker ?? 0) < 3)) return false;
  behaviorOf(bot).ownerSelectedSkill = true;
  bot.skill=skill;
  bot.additionalSkills = orderAdditionalSkills(skill, additionalSkills ?? bot.additionalSkills ?? []);
  world.ownerCommands[requestId] = { botId, skill, additionalSkills: additionalSkills && bot.additionalSkills };
  const extra = bot.additionalSkills.length ? " with " + bot.additionalSkills.join(", ") + " as additional skills" : "";
  addBotHistory(world, bot.id, "Player assigned " + skill + extra + ".");
  world.revision++;
  return true;
}
