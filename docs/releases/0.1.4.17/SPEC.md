# Spec v0.1.4.17 "Stability 2"

The rows are those of `PLAN.md` section 4; the ids are the plan's. Where this file and the plan differ, this file wins;
where `HANDOFF.md` differs, the handoff wins. Part B (N-2) is built and proven (W138).

## 0. Rules

1. Every text below is used word for word. `<...>` is a slot. A text of the code that this file does not name stays.
2. Change only the files of your part (section 1), and in a shared file only the functions named for you. A change you need
   elsewhere is a request in your report.
3. No git command that writes. The lead commits.
4. A fix has no switch and no new setting. It changes the behaviour its row names and nothing beside it. A pinned test that
   the row makes wrong changes with it, and the report names it.
5. No new model call. The prompt's pinned limits stay.
6. Pure rules in `*_logic.js` with unit tests; packs reach each other through `ctx` only. A skill returns
   `{ ok, reason, text }`, never throws, and answers `interrupted` when it is stopped.
7. No signature and no meaning of a return value of `src/agent/library/skills.js` changes.
8. New unit tests: `tests/unit/yb_*` (E1), `yc_*` (E2), `yd_*` (E3). A test ends by itself. Every row has a test that fails
   on the code before it.
9. CLAUDE.md holds: no `keys.json`, nothing under `bots/`, no port 55916, no real model, only processes you started killed.

## 1. Parts and owners

| Part | Owner | Files |
|---|---|---|
| A (N-1, S3, S4a) and G (M-8, S4c) | E1 | `src/agent/packs/home/*`, `src/agent/modes.js` (`night_shelter` only), `src/agent/areas/auto_home.js`, `src/agent/agent.js`, `src/agent/watch/*`, `src/agent/restart_context.js`, `src/agent/commands/actions.js` (`!goToBed`, `!rememberArea`, `!setArea`, `!rememberHere`), `src/agent/library/skills.js` (`goToBed`, the bed rule of `placeBlock`), `profiles/defaults/_default.json` |
| E (M-1 to M-4, S7, S8, S4b) | E2 | `src/agent/packs/farming/*`, `src/agent/packs/storage/*`, `src/agent/areas/area_guard.js`, `src/agent/reflex/item_logic.js`, `src/agent/modes.js` (`item_collecting` only), `src/agent/library/skills.js` (`putInChest`, `takeFromChest`, `viewChest`, `discard`, `pickupNearbyItems` and their helpers), `src/agent/commands/actions.js` (the chest and farm commands) |
| C (N-3, N-4, M-7, B-15), D (N-5), F (S5, S9, S11) | E3 | `src/agent/library/way_logic.js`, `src/agent/reflex/stuck_logic.js`, `src/agent/modes.js` (`unstuck`, `stuckSample` only), `src/agent/packs/mining/*`, `src/agent/packs/wood/*`, `src/agent/coder.js`, `src/agent/action_manager.js`, `src/agent/chat_gate.js`, `src/agent/library/skills.js` (`craftRecipe`, `inCanopyHere` and the canopy movements), the food trip of `src/agent/packs/home/food.js` and `food_logic.js` (S5) |
| The scenarios W137 to W145 | the lead | `tests/world/*` |

## 2. Part A: the night and the beds (E1)

**N-1.**
- `bedNearWork({ botPos, home, beds, dimension })`, pure, in `sleep_logic.js`: the bot is away from home when the home (the
  place `home`, else the home area `findShelter` would choose) is more than 96 blocks off (straight line, x/z) or unknown.
  Away: the nearest usable bed within 48 blocks of the bot that is nearer than the home, saved beds before others
  (`my_bed`, a bed in a saved home or shelter), else a village house's. At home: null, everything as before.
- Usable away from home: not occupied, not in a trading hall (the box or the place), no villager lying in it. The rules of a
  villager or a job site within 8 blocks do not count away from home. At home every rule of 0.1.4.16's F6 stays.
- `night_shelter`: with such a bed the bot goes there and sleeps; it says `It is getting dark. I sleep in the bed at
  (x, y, z), near my work.` A bed it cannot reach is tried once per night; then the way home as today. With no home known and
  a bed near, the bed is used and the no-home line is not said.
- A walk whose goal is a bed is never cut by `night_shelter`: `!goToBed` as today, and a `!goToCoordinates` or
  `!goToRememberedPlace` whose target lies within 3 blocks of a bed block or of the place `my_bed`, whenever it was ordered.
- `!goToBed`: when no usable bed stands within 32 blocks, the saved beds of this dimension farther off are tried, nearest
  first (`my_bed`, the beds of saved homes). `sleepInBed` keeps its texts.
- The bot closes the door of the house it sleeps in, as `goToShelter` does for a saved building; a village house has no saved
  area, so the door service covers it.

**S3.** "this is the shelter" (`!rememberArea("shelter")`, `!rememberHere("shelter")`, `!setArea` of that name) with the bot
inside a saved home: the home keeps its name and gets the shelter mark, no new area and no place `shelter` are saved, the
answer is `"home" is the shelter.` (`"<area name>" is the shelter.`). The place `home` of a saved home is the cell inside its
door; where the code moves the place `home` to the bot's position while a home area exists, it uses that cell. Without a saved
home nothing changes.

**S4a.** The bot puts down a bed only where both cells stand on solid ground of the same level and the place is not in a
tunnel (use the tunnel rule that exists, `areas/area_scan.js` or `where_am_i.js`; 0.1.4.14 refuses a 1-wide tunnel, the row
extends it to 2-wide). Refused: `I do not put a bed in a tunnel.`

## 3. Part C: ways and climbs (E3)

- **N-3.** `inCanopy`: the neighbours of the feet cell and of the head cell count together (without the two cells themselves),
  leaves in two or more of them. The trap of 2026-11-19 is a test: no leaf beside the feet, leaves at the head on every side
  and above. `mayDigOnFallback` and the long way follow.
- **N-4.** A damaged, unenchanted item (`iron_sword[damage=99]`) in `xw_enchants_of`. No code.
- **M-7.** A bot on a ladder, a vine or scaffolding whose height changed by 0.5 or more since the last sample is moving. A stop
  on one gets 40 s in place of 20 s. Everywhere else 20 s.
- **B-15.** The staircase of a shaft starts below the surface: never a step in the open air. When the ladders run out within
  the reach of the surface, the stop says `I ran out of ladders at (x, y, z).` and names no lava, water or cave that is not
  there.

## 4. Part D: wood (E3)

**N-5.** After the last tree a second pickup pass: the drops of the wood kinds within 12 blocks and 12 levels of any tree cut in
this run, at most 60 s, not into water or lava. A log out of reach from the ground is cut from a pillar of dirt or cobblestone of
up to 12 blocks beside or in the trunk's column; `pillarFailed` counts for its tree only. The pillar is taken down, also after a
failure and after a stop when the bot can. `too high` counts only logs that still stand out of reach at the end, read from the
world; `lie on the ground` only drops that still lie there. The texts stay.

## 5. Part E: farms and chests (E2)

**The farm's chest (M-1).** For the farm `<farm>`: the place `<farm>_chest`, else the place `farm_chest`, when a container stands
within 2 blocks of it; else the known container nearest the farm's box. `farmChests` (pure) orders the candidates: the farm's
chest, then the containers by their distance to the farm's box; never one inside a trading hall (area kind or name
`trading_hall`, `trading_hall_<n>`) unless it is the named one. `storeItems` takes the order through its options
(`chests: [...]`).

**A full chest (M-2).** When the farm's chest has no room for the harvest, the bot places a chest beside it: in reach, on solid
ground, air above, never on farmland, a crop, water, a path (`dirt_path`), a door's cells or the cells in front of it, and not so
that it joins another chest than the full one (a double chest with the full one is wanted). From the bag, else crafted from 8
planks (planks from logs count). Texts: `The chest at (x, y, z) is full. I placed a new one at (x, y, z).`; without either `The
chest at (x, y, z) is full. I need a chest or 8 planks for a new one.`; with no free cell `The chest at (x, y, z) is full and I
find no free place beside it.` The new chest goes into the chest index. When the farm's chest is a saved place, the place stays.

**M-3.** The area guard of a farm area lets the bot break `sugar_cane` whose block below is `sugar_cane` too. The bottom block
stays protected.

**M-4.** The stand cells around a ripe plant (its own cell, the eight around it, the next level up or down) are tried in turn,
nearest first, 5 s each and 30 s in all; the field's rules (no doors, no sprint) hold only inside a fenced field. Unreached
plants are named: `I could not reach the ripe plants at (x, y, z), (x, y, z).` (one: `the ripe plant at (x, y, z)`; more than 4:
the first 4 and `and <n> more`).

**S4b.** The farm round leaves the farm's box by at most 16 blocks except on the way to a chest. Bone meal taken for the round is
used on the farm's crops or put back into the farm's chest at the end.

**S7.** A full bag, the nearest known container with room more than 48 blocks off, and a chest in the bag: the bot places it
where it stands by the rules of M-2 (without the join), stores by the keep rules, saves the place `cache_<n>` (the first free
number) and says `My bag is full. I placed a chest at (x, y, z) and stored <items> there: cache_<n>.` Without a chest in the bag
it carries the bag back. This belongs to `storeItems` when a pack calls it for a full bag (`options.fullBag`), so the mining, the
wood and the farming share it; the callers outside part E are a request to E3. Items the bot dropped with `!discard` are left out
of every automatic pickup for 60 s (by entity id, noted when they are tossed); an order `!pickUpItems` still takes them.

**S8.**
- `!putInChest`, `!takeFromChest`, `!viewChest` build on `openChestAt` and `untilChestStopped` (part B). The chest is the nearest
  container block; for a double chest its halves are one, two stacked chests are two. When the nearest is full and another
  within 32 blocks has room for the item, the bot does not switch by itself: it says the full text.
- `putInChest` moves every stack of the item up to the count; the count said is the count that left the bag. Texts: `Successfully
  put <n> <item> in the chest at (x, y, z).`; full `The chest at (x, y, z) is full; I put nothing in.`; partly `I put <n> <item> in
  the chest at (x, y, z); it is full now. I still carry <m>.` `takeFromChest`: `Successfully took <n> <item> from the chest at
  (x, y, z).`
- Every chest a command or a pack opens updates the chest index (`recordContainer`), after the transfer.

## 6. Part F: supplies, crafting, the code (E3)

- **S5.** A supply is fetched only from a chest within 48 blocks of the bot; else the bot goes without what the trip can do
  without and says `I have no <things> and the nearest chest with them is <n> blocks away. I go without.` What the trip cannot do
  without (a pickaxe) stays as today. Food is fetched once per trip and once per hunger: after a fetch, no second walk for food
  while the bag holds food or within 5 minutes. Everything stored or fetched is named (cobblestone too).
- **S9.** `craftRecipe` crafts one unit at a time (a unit: one use of the recipe, `num` uses as today), reading the bag before
  each. Success as today. `Not enough <item> to craft <num>, crafted <k>. You now have <n> <item>.` only when the bag lacks the
  next unit. The stop ends it between units: `I stopped after <k> of <num>. You now have <n> <item>.`
- **S11.** Every function of `skills` (and `customSkills`) that generated code calls checks `bot.interrupt_code` before it starts
  and throws an error of the name `CodeStopped` when it is set; `log` and `world` do not. The `skills` object the code gets is a
  wrapper made for the compartment; the packs and commands keep the plain functions. An action of generated code that still runs
  10 s after the stop is left behind: the action manager marks it ended (`executing` false), clears the control states, stops the
  path search and the dig, closes an open window, the agent says `I stopped the code.` and the process lives. What the left code
  does later has no effect on a newer action: its wrapper stays stopped for ever, not only while `interrupt_code` is set, its
  output is dropped, and its end does not touch `executing` or the label of the newer action. Every other action keeps today's
  end of the process. An endless loop without a skill call blocks the event loop; nothing can be done, as the plan says.

## 7. Part G: talk and orders (E1)

**M-8.** A line of the supervisor relayed to the chat (`reply`, `say`, `update`) whose text holds a question mark opens a claim: the
owner's next chat line within 60 s goes to the supervisor as its message event (as a line that names it), and no bot acts on it.
The claim ends with that line, with the 60 s, and when the supervisor is not connected. A line that names a bot, or that is a typed
command (`!...`), goes to the bot and leaves the claim open; a line that names the supervisor goes to it as today and ends the
claim. Only a line of a player, never of a bot. The spoken words `stop` and `!stop` always go to the bot. Pure:
`claimLine({ claim, line, now, names, supervisor })` in the module that decides who a line addresses.

**S4c.** The start asks nothing about an area that is saved. The prompt already has where the bot is; the profile gets examples:
"where are you?" answered with the nearest saved place and the coordinates, and "it's all good now" answered without a command.
Keep the examples short; the pinned prompt limits hold.

## 8. The scenarios (the lead)

W137 `bed_near_work`, W138 `death_at_chest` (done), W139 `leaf_trap`, W140 `all_the_logs`, W141 `farm_chest`, W142
`chests_and_counts`, W143 `code_stops`, W144 `supervisor_question`, W145 `long_ladder`, as `PLAN.md` section 7 describes them. An
engineer runs the scenario of its part when it is there: `node tests/world/run.js <name>`. Two runs at once start 20 s apart.
