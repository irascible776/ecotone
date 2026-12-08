export const gameDay = 24 * 60 * 1000;
export const settings = {
  stepMs: 260, workMs: 900, idleMs: 10_000, vision: 4, rememberedPlaces: 12,
  scoutIntervalMs: 56_000, scoutMealBufferMs: 20_000, berryTipMs: 120_000,
  practiceMs: 4_000, chatMs: 4_000, chatIntervalMs: 110_000,
  berriesRegrowMs: 12 * 60 * 1000, cropGrowthMs: 16 * 60 * 1000,
  compostReadyMs: 6 * 60 * 1000, treeRegrowMs: 3 * gameDay, treeCap: 72,
  shelterCost: 6, hallCapacity: 4, shelterCapacity: 3, maximumBots: 18,
  moveOutRetryMs: gameDay / 8, moveOutRequestMs: gameDay / 2,
  familyVisitMs: 45_000, familyVisitRetryMs: gameDay / 4,
  lifespanDays: 30, missedMealsBeforeDeath: 3, pairingRetryMs: gameDay / 4,
};
