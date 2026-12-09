import { specialistSkills } from "../shared/protocol.js";
import { behaviorOf, inheritPersonality, learnFromDecision, showBotBubble } from "./bot_behavior.js";
import { areCloseRelatives, rememberKnownGrandparents } from "./bot_family.js";
import { establishFamilyHome, homeDoor, homeForFamily, moveBotIntoShelter, type FamilyHome } from "./bot_housing.js";
import { chooseNewbornPrimarySkill } from "./bot_specialization.js";
import { pairingDecision, type WorkDecision } from "./colony_choices.js";
import { botPantry, foodTarget } from "./household_stock.js";
import { gameDay, settings } from "./settings.js";
import { addBot, addBotHistory, botHasSkill, distance, nextRandom, scheduleEvent, tileIndex, tilePoint, type Bot, type BotAction, type World } from "./world.js";

export function canConsiderStartingFamily(world: World, bot: Bot): boolean {
  return bot.missedMeals === 0 && bot.adultAt <= world.time && !bot.food && !bot.wood &&
    (bot.behavior?.nextPairingAt ?? 0) <= world.time &&
    (bot.behavior?.chattingUntil ?? 0) <= world.time && (bot.behavior?.teachingUntil ?? 0) <= world.time;
}

function declinedVisitWith(world: World, bot: Bot, neighbor: Bot): boolean {
  const refusal = bot.behavior?.declinedFamilyVisit;
  return refusal?.hostId === neighbor.id && refusal.until > world.time;
}

function checkFamilyRules(world: World, proposer: Bot, neighbor: Bot): FamilyHome | undefined {
  if (world.bots.length >= settings.maximumBots || proposer.sex === neighbor.sex ||
      (proposer.partnerId && proposer.partnerId !== neighbor.id) ||
      (neighbor.partnerId && neighbor.partnerId !== proposer.id) ||
      declinedVisitWith(world, proposer, neighbor) || declinedVisitWith(world, neighbor, proposer) ||
      areCloseRelatives(proposer, neighbor)) return;
  return homeForFamily(world, proposer, neighbor);
}

export function canStartFamilyWith(world: World, first: Bot, second: Bot): boolean {
  return first !== second && canConsiderStartingFamily(world, first) && canConsiderStartingFamily(world, second) &&
    checkFamilyRules(world, first, second) !== undefined;
}

export function findNeighborsToAskAboutFamily(world: World, bot: Bot): BotAction[] {
  if (world.bots.length >= settings.maximumBots || !canConsiderStartingFamily(world, bot)) return [];
  const neighbors = world.bots.flatMap(neighbor => {
    const tilesAway = distance(bot.position, neighbor.position);
    if (neighbor === bot || tilesAway > settings.vision || neighbor.action || neighbor.behavior?.familyVisit ||
        !canConsiderStartingFamily(world, neighbor) || !checkFamilyRules(world, bot, neighbor)) return [];
    return [{ neighbor, preference: (bot.behavior?.trust?.[neighbor.id] ?? 0) - tilesAway }];
  });
  neighbors.sort((first, second) => second.preference - first.preference || first.neighbor.id.localeCompare(second.neighbor.id));
  return neighbors.map(({ neighbor }) => ({
    name: "propose family",
    companionId: neighbor.id,
    target: tileIndex(neighbor.position.x, neighbor.position.y),
  }));
}

export function proposeFamilyOnArrival(world: World, proposer: Bot, invitation: BotAction): void {
  const neighbor = world.bots.find(bot => bot.id === invitation.companionId);
  if (!neighbor || neighbor.action || neighbor.behavior?.familyVisit || distance(proposer.position, neighbor.position) > 1 ||
      !canConsiderStartingFamily(world, proposer) || !canConsiderStartingFamily(world, neighbor)) return;
  const home = checkFamilyRules(world, proposer, neighbor);
  if (!home) return;

  const offer = pairingDecision(world, proposer, neighbor);
  if (offer.choice === "Wait") {
    waitBeforeTryingAgain(world, proposer, offer, "Decided to wait before asking " + neighbor.name + " to start a family.");
    return;
  }

  addBotHistory(world, proposer.id, "Asked " + neighbor.name + " to start a family.");
  showBotBubble(proposer, world.time, "speech", "Would you like to raise a child together?");
  const answer = pairingDecision(world, neighbor, proposer);
  if (answer.choice === "Wait") {
    behaviorOf(proposer).nextPairingAt = world.time + settings.pairingRetryMs;
    showBotBubble(neighbor, world.time, "speech", "I’d like to wait before raising a child.");
    waitBeforeTryingAgain(world, neighbor, answer, "Asked " + proposer.name + " to wait before raising a child.");
    addBotHistory(world, proposer.id, neighbor.name + " wanted to wait before raising a child.");
    return;
  }

  addBotHistory(world, neighbor.id, "Agreed to raise a child with " + proposer.name + ".");
  for (const parent of [proposer, neighbor]) behaviorOf(parent).nextPairingAt = world.time + 4 * gameDay;
  const decisions = [{ botId: proposer.id, trial: offer }, { botId: neighbor.id, trial: answer }];
  const [mother, father] = proposer.sex === "female" ? [proposer, neighbor] : [neighbor, proposer];
  welcomeChild(world, home, mother, father, decisions);
}

function waitBeforeTryingAgain(world: World, bot: Bot, decision: WorkDecision["trial"], reason: string): void {
  behaviorOf(bot).nextPairingAt = world.time + settings.pairingRetryMs;
  const foodIsTight = botPantry(world, bot).food < foodTarget(world, bot, 3);
  learnFromDecision(bot, decision, foodIsTight ? 0.15 : -0.06, reason, world.time);
  addBotHistory(world, bot.id, reason);
}

function welcomeChild(world: World, home: FamilyHome, mother: Bot, father: Bot, parentDecisions: WorkDecision[]): void {
  const inheritedSkills = specialistSkills.filter(skill => skill !== "toolmaker" && (botHasSkill(mother, skill) || botHasSkill(father, skill)));
  const primarySkill = chooseNewbornPrimarySkill(world, inheritedSkills);
  const sex = nextRandom(world) < 0.5 ? "male" : "female";
  establishFamilyHome(world, home, mother, father);
  const child = addBot(world, "Sprout " + ++world.births, primarySkill, sex, tilePoint(homeDoor(world, mother)));
  moveBotIntoShelter(world, child, home.shelter);
  inheritPersonality(child, mother, father, nextRandom(world), nextRandom(world));
  const reviewAt = world.time + gameDay;
  (world.birthDecisions ??= []).push({ childId: child.id, parents: parentDecisions, reviewAt });
  scheduleEvent(world, reviewAt, { kind: "review birth" });
  showBotBubble(mother, world.time, "speech", "Welcome, " + child.name + ".");
  child.additionalSkills = inheritedSkills.filter(skill => skill !== primarySkill);
  child.birth = {
    parents: [{ id: mother.id, name: mother.name }, { id: father.id, name: father.name }],
    inheritedSkills,
  };
  rememberKnownGrandparents(world);
  const inheritance = inheritedSkills.length ? " Inherited skills: " + inheritedSkills.join(", ") + "." : "";
  addBotHistory(world, child.id, "Born to " + mother.name + " and " + father.name + "." + inheritance);
  addBotHistory(world, mother.id, child.name + " was born to you and " + father.name + "." + inheritance);
  addBotHistory(world, father.id, child.name + " was born to you and " + mother.name + "." + inheritance);
}

