# game

The simulation rules and saved world state. Start at `actions.ts` for decisions, daily tree regrowth, and abandoned excess shelter reclamation, or `world.ts` for the starter map and `shelterBuildLimit` tracking. Uses shared types and has no browser or database dependencies.

- `bot_behavior.ts` holds the decision scores, inherited traits, feelings, and trust.
- `bot_scouting.ts` handles resource discoveries and passing tips between bots.
- `colony_choices.ts` links choices about food, shelter, and pairing to their outcomes.
- `bot_move_out.ts` handles an adult’s choice to stay or move out, building requests, and the food transferred on arrival.
- `bot_visits.ts` lets bots invite a neighbor to town hall and handles the agreed visit.
- `bot_housing.ts` validates connected entrances before building and assigns or shares homes and `bot_social.ts` handles apprenticeships and sharing meals.
- `bot_specialization.ts` balances primary skills while preserving owner assignments and learned abilities.

- `soil.ts` calculates recovery while fields lie fallow. `compost_learning.ts` scores the effects of compost at harvest.
- `bot_family.ts` remembers known ancestry and checks which bots are too closely related to pair. `bot_pairing.ts` handles a bot approaching a nearby candidate, their independent choices, and the birth if both agree.

- `household_stock.ts` owns the pantries, home gardens, and migration from the original shared supply. `bot_housing.ts` chooses and funds a family home.
- `resource_claims.ts` handles competing claims when several bots finish at the same wild resource.

- `bot_meals.ts` spreads meal deadlines and updates older saves without adding a meal.
- `bot_search.ts` scores emergency search directions and expands the reachable search after repeated empty trips. `bot_skills.ts` turns experience into shorter work times.

- `household_economy.ts` holds wallets and tool orders. `toolmaking.ts` lets bots study, build workshops, trade, make tools, and open farm plots.
- `fishing.ts` handles riverbank access, recovering fish stocks, and bait learning. `construction_learning.ts` tests bridge layouts on copied terrain before a builder commits wood.

- `household_food_plan.ts` chooses a household’s preferred food source and tool from reachable banks, fish stock, fertile fields, and skills. Bottlenecks and low supplies can change the next action.
