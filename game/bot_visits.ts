import { behaviorOf, chooseOption, showBotBubble } from "./bot_behavior.js";
import { homeDoor, vacantShelter } from "./bot_housing.js";
import { canConsiderStartingFamily, canStartFamilyWith } from "./bot_pairing.js";
import { botPantry, foodTarget, homeId, residentsOf } from "./household_stock.js";
import { settings } from "./settings.js";
import { addBotHistory, colonyBedCount, nextRandom, scheduleEvent, tileIndex, type Bot, type BotAction, type World } from "./world.js";

type VisitTurn = BotAction | "waiting" | undefined;

function mealIsComingSoon(world: World, bot: Bot): boolean {
  return world.events.some(event => event.kind === "meal" && event.botId === bot.id &&
    event.due - world.time < settings.scoutMealBufferMs);
}

function hasTimeForVisit(world: World, bot: Bot): boolean {
  return canConsiderStartingFamily(world, bot) && botPantry(world, bot).food >= foodTarget(world, bot, 2) &&
    !mealIsComingSoon(world, bot);
}

function isAtTownHall(world: World, bot: Bot): boolean {
  return tileIndex(bot.position.x, bot.position.y) === world.hall;
}

export function continueFamilyVisit(world: World, bot: Bot): VisitTurn {
  const host = bot.behavior?.familyVisit ? bot :
    world.bots.find(other => other.behavior?.familyVisit?.guestId === bot.id);
  const visit = host?.behavior?.familyVisit;
  if (!host || !visit) return;
  const guest = world.bots.find(other => other.id === visit.guestId);
  if (visit.until <= world.time || !hasTimeForVisit(world, bot) || (visit.guestId && !guest) ||
      (guest && !canStartFamilyWith(world, host, guest))) {
    delete behaviorOf(host).familyVisit;
    return;
  }

  if (!isAtTownHall(world, bot)) return { name: "visit town hall", target: world.hall, companionId: host.id };
  if (bot === host && guest && isAtTownHall(world, guest) && !guest.action) {
    return { name: "propose family", target: world.hall, companionId: guest.id };
  }
  bot.task = guest ? "Waiting to meet " + (bot === host ? guest.name : host.name) : "Open to a visit at town hall";
  scheduleEvent(world, Math.min(visit.until, world.time + settings.idleMs), { kind: "bot thinks", botId: bot.id });
  return "waiting";
}

export function chooseFamilyVisit(world: World, bot: Bot): BotAction | undefined {
  if (world.bots.length >= settings.maximumBots || (bot.behavior?.nextFamilyVisitAt ?? 0) > world.time ||
      !hasTimeForVisit(world, bot)) return;
  const hosts = world.bots.filter(host => {
    const visit = host.behavior?.familyVisit;
    return visit && !visit.guestId && visit.until > world.time && canStartFamilyWith(world, bot, host);
  });
  hosts.sort((first, second) => (bot.behavior?.trust?.[second.id] ?? 0) - (bot.behavior?.trust?.[first.id] ?? 0));
  const host = hosts[0];
  const home = homeId(world, bot);
  if (!host) {
    if (home === world.hall || tileIndex(bot.position.x, bot.position.y) !== homeDoor(world, bot)) return;
    const otherResidents = residentsOf(world, home).length - 1;
    const couldUseOwnHome = otherResidents === 0 || (otherResidents === 1 && bot.partnerId);
    if (!couldUseOwnHome && (bot.partnerId || vacantShelter(world) === undefined)) return;
    if (colonyBedCount(world) <= world.bots.length) return;
  }

  const behavior = behaviorOf(bot);
  const friendliness = behavior.personality.friendliness / 100;
  const trust = host ? (behavior.trust?.[host.id] ?? 0) / 200 : 0;
  const decision = chooseOption(bot, "social", ["Visit", "Stay"], friendliness, friendliness - 0.32 + trust, nextRandom(world));
  behavior.nextFamilyVisitAt = world.time + settings.familyVisitRetryMs;
  if (decision.choice === "Stay") {
    if (host) {
      behavior.declinedFamilyVisit = { hostId: host.id, until: behavior.nextFamilyVisitAt };
      addBotHistory(world, bot.id, "Chose to wait before visiting " + host.name + " at town hall.");
    }
    return;
  }

  if (host) {
    behaviorOf(host).familyVisit!.guestId = bot.id;
    addBotHistory(world, bot.id, "Accepted " + host.name + "’s invitation to meet at town hall.");
    addBotHistory(world, host.id, bot.name + " accepted my invitation to meet at town hall.");
    showBotBubble(bot, world.time, "thought", "I’ll meet " + host.name + " at town hall.");
  } else {
    behavior.familyVisit = { until: world.time + settings.familyVisitMs };
    addBotHistory(world, bot.id, "Invited a neighbor to meet at town hall.");
    showBotBubble(bot, world.time, "thought", "I’d like to meet someone at town hall.");
  }
  return { name: "visit town hall", target: world.hall, companionId: host?.id ?? bot.id };
}

export function closeFamilyVisit(world: World, hostId: string | undefined): void {
  const host = world.bots.find(bot => bot.id === hostId);
  if (host?.behavior) delete host.behavior.familyVisit;
}
