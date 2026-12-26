import * as mc from "../../utils/mcdata.js";
import * as world from "./world.js";
import pf from 'mineflayer-pathfinder';
import Vec3 from 'vec3';
import settings from "../../../settings.js";
import agentSettings from "../settings.js";
import { isOreName, oreInSight, oreKind, outOfSightText, sightRange, SIGHT_TEXT_DISTANCE } from "./ore_sight_logic.js";
import { ladderStepTowards, ladderWayTowards, STEP_RULES } from "./ladder_pass.js";
import { findOpenables, openDoor, passThrough, reserveDoor } from "../packs/home/doors.js";
import { noteTowardReserved, releasePassedToward } from "./toward_doors.js";
import { applyKeepOut, walkNear } from "../packs/home/motion.js"; // v0.1.4.16 (F10): applyKeepOut, the no_enter areas of every walk
import { BOAT_TEXTS, GIVE_TEXTS, SURFACE_TEXTS } from "./skill_texts.js";
import { sideOf } from "../packs/home/door_logic.js";
import { acquireEatLock } from "../packs/home/eat_lock.js";
import { pickupStands } from "../packs/home/pickup_logic.js"; // v0.1.4.14 (W122): where the bot stands to get a drop
import { wakeUp } from "../packs/home/wake.js";
// v0.1.4.13 (part Q): the way and the safety (Q2, Q5, Q7), the drops left alone (Q5, Q6), the gate of a pen (Q8)
import { KIT_HINT, KIT_HINT_RANGE, SHAFT_RULES, containerFullText, dropOf, giveFailedText, givenNoneText, isContainerName, isShaftPath, kindsGiven,
    ladderShaftText, laddersNeeded, noLaddersText, notMineText, routeText, shaftStoppedText, surfaceRoutes, unsafeBlockText, wantsKitHint,
    // v0.1.4.14, the play of 2026-11-09 (SPEC 8.3.1, 8.4): the fallback of the way (P-19), the honest count (P-20), the give beside
    // water (P-25), the drops of a kill (P-26), the boats (P-28), the sprint and the long way (P-29)
    BOAT_RANGE, KILL_DROP_RULES, brokeNoneText, drySides, fallbackAllowed, isLongWay, longWayText, mayDigOnFallback,
    nearestBoat, noWayText, notPlacedText, stoodReason, wetGiveText, wetLine,
    // v0.1.4.16 (F7): the leaves of a canopy are a way out (inCanopy, isLeavesName)
    inCanopy, isLeavesName } from "./way_logic.js";
import { maySprint } from "../packs/home/food_logic.js"; // v0.1.4.14 (P-29): no sprint below 7 food points, one rule for every walk
import { digLadderShaft, ladderCount } from "./ladder_shaft.js";
import { leftAlone, startTossing, takeLeaveText } from "../reflex/drop_watch.js";
import { leaveThingsText } from "../reflex/drop_logic.js";
import { penGateRefusal, takePenText } from "../areas/pen_gate.js";
import { penAgainText } from "../areas/keep_out_logic.js";

const blockPlaceDelay = settings.block_place_delay == null ? 0 : settings.block_place_delay;
const useDelay = blockPlaceDelay > 0;

export function log(bot, message) {
    /**
     * Add a message to the bot's action output, which is reported back when the action finishes. Very long output is shortened.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} message, the message to log.
     * @returns {void}
     * @example
     * skills.log(bot, "Collected 10 oak logs.");
     **/
    bot.output += message + '\n';
}

async function autoLight(bot) {
    if (world.shouldPlaceTorch(bot)) {
        try {
            const pos = world.getPosition(bot);
            if (bot.areaGuard && bot.areaGuard.canPlace(pos, 'torch') === false)
                return false; // a protected area (v0.1.4.6): no torch and no log line
            return await placeBlock(bot, 'torch', pos.x, pos.y, pos.z, 'bottom', true);
        } catch (err) {return false;}
    }
    return false;
}

async function equipHighestAttack(bot) {
    let weapons = bot.inventory.items().filter(item => item.name.includes('sword') || (item.name.includes('axe') && !item.name.includes('pickaxe')));
    if (weapons.length === 0)
        weapons = bot.inventory.items().filter(item => item.name.includes('pickaxe') || item.name.includes('shovel'));
    if (weapons.length === 0)
        return;
    weapons.sort((a, b) => b.attackDamage - a.attackDamage);
    let weapon = weapons[0];
    if (weapon)
        await bot.equip(weapon, 'hand');
}

export async function craftRecipe(bot, itemName, num=1) {
    /**
     * Attempt to craft the given item name from a recipe. May craft many items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to craft.
     * @returns {Promise<boolean>} true if the recipe was crafted, false otherwise.
     * @example
     * await skills.craftRecipe(bot, "stick");
     **/
    let placedTable = false;

    // v0.1.4.16 (F5, the play of 2026-11-11: a table craft broken by the reflex unstuck): the craft runs with the mode unstuck
    // paused, as a pack command does (pauseUnstuck of actions.js: bot.modes.pause('unstuck')); the modes release the pause
    // when the bot is idle again, as for every pack command. Never throws.
    try {
        bot.modes?.pause?.('unstuck');
    } catch (err) {
        console.warn('Could not pause the mode unstuck for the craft:', err?.message ?? err);
    }

    if (!mc.getItemCraftingRecipes(itemName)?.length) { // null: no recipe, or not an item
        log(bot, `${itemName} is either not an item, or it does not have a crafting recipe!`);
        return false;
    }

    // get recipes that don't require a crafting table
    let recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, null); 
    let craftingTable = null;
    const craftingTableRange = 16;
    placeTable: if (!recipes || recipes.length === 0) {
        recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, true);
        if(!recipes || recipes.length === 0) break placeTable; //Don't bother going to the table if we don't have the required resources.

        // Look for crafting table
        craftingTable = world.getNearestBlock(bot, 'crafting_table', craftingTableRange);
        if (craftingTable === null){

            // Try to place crafting table
            let hasTable = world.getInventoryCounts(bot)['crafting_table'] > 0;
            if (hasTable) {
                // v0.1.4.14 (W122, the forest floor: slopes, leaves, grass and flowers): the cells around the bot are tried
                // in turn; when none takes the table the bot says so, never the library's "Recipe requires craftingTable"
                craftingTable = await placeCraftingTable(bot);
                if (!craftingTable) {
                    log(bot, TABLE_NOT_PLACED);
                    return false;
                }
                recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, craftingTable);
                placedTable = true;
            }
            else {
                log(bot, `Crafting ${itemName} requires a crafting table.`)
                return false;
            }
        }
        else {
            recipes = bot.recipesFor(mc.getItemId(itemName), null, 1, craftingTable);
        }
    }
    if (!recipes || recipes.length === 0) {
        log(bot, `You do not have the resources to craft a ${itemName}. It requires: ${Object.entries(mc.getItemCraftingRecipes(itemName)[0][0]).map(([key, value]) => `${key}: ${value}`).join(', ')}.`);
        if (placedTable) {
            await collectBlock(bot, 'crafting_table', 1);
        }
        return false;
    }
    
    if (craftingTable && bot.entity.position.distanceTo(craftingTable.position) > 4) {
        await goToNearestBlock(bot, 'crafting_table', 4, craftingTableRange);
    }

    const recipe = recipes[0];
    console.log('crafting...');
    //Check that the agent has sufficient items to use the recipe `num` times.
    const inventory = world.getInventoryCounts(bot); //Items in the agents inventory
    const requiredIngredients = mc.ingredientsFromPrismarineRecipe(recipe); //Items required to use the recipe once.
    const craftLimit = mc.calculateLimitingResource(inventory, requiredIngredients);
    
    try {
        await bot.craft(recipe, Math.min(craftLimit.num, num), craftingTable);
    } catch (err) {
        // v0.1.4.14: the library's text of a missing table is no answer for the player
        if (/requires craftingTable/i.test(`${err?.message ?? err}`)) {
            log(bot, TABLE_NOT_PLACED);
            return false;
        }
        throw err;
    }
    if(craftLimit.num<num) log(bot, `Not enough ${craftLimit.limitingResource} to craft ${num}, crafted ${craftLimit.num}. You now have ${world.getInventoryCounts(bot)[itemName]} ${itemName}.`);
    else log(bot, `Successfully crafted ${itemName}, you now have ${world.getInventoryCounts(bot)[itemName]} ${itemName}.`);
    if (placedTable) {
        await collectBlock(bot, 'crafting_table', 1);
    }

    //Equip any armor the bot may have crafted.
    //There is probablly a more efficient method than checking the entire inventory but this is all mineflayer-armor-manager provides. :P
    bot.armorManager.equipAll(); 

    return true;
}

// v0.1.4.14 (W122): the answer when no cell around the bot takes the crafting table, word for word.
const TABLE_NOT_PLACED = 'I could not place my crafting table here.';
// The blocks a placed table may replace besides air: plants without collision (grass, ferns, flowers), never a torch,
// a rail, a sign, a liquid and the like.
const NOT_REPLACED = /(water|lava|fire|torch|rail|sign|button|lever|plate|redstone|portal|ladder|vine|wire|banner|head|skull|bubble|light|web|scaffolding)/;

// v0.1.4.14 (W122): the cells for a crafting table around the bot, nearest first, the bot's own level first: within 2
// blocks sideways and 1 up or down (a slope), not the bot's own column, the cell air or a plant without collision, the
// block under it solid. At most 8. Never throws.
function tableCells(bot) {
    const out = [];
    try {
        const me = bot.entity.position;
        const feet = new Vec3(Math.floor(me.x), Math.floor(me.y), Math.floor(me.z));
        for (let dy = -1; dy <= 1; dy++)
            for (let dx = -2; dx <= 2; dx++)
                for (let dz = -2; dz <= 2; dz++) {
                    if (dx === 0 && dz === 0)
                        continue;
                    const p = feet.offset(dx, dy, dz);
                    const at = bot.blockAt(p);
                    const below = bot.blockAt(p.offset(0, -1, 0));
                    if (!at || !below)
                        continue;
                    const row = bot.registry?.blocksByName?.[at.name];
                    const free = ['air', 'cave_air'].includes(at.name) || ((at.boundingBox ?? row?.boundingBox) === 'empty' && !NOT_REPLACED.test(at.name));
                    if (!free || (below.boundingBox ?? bot.registry?.blocksByName?.[below.name]?.boundingBox) !== 'block')
                        continue;
                    out.push({ p, d: Math.abs(dy) * 10 + Math.hypot(dx, dz) });
                }
    } catch (err) {
        // the cells found so far
    }
    return out.sort((a, b) => a.d - b.d).slice(0, 8).map(c => c.p);
}

// v0.1.4.14 (W122): places the crafting table of the bag on the first cell around the bot that takes it (placeBlock
// breaks a flower or grass in the way); the table block, or null when no cell took it. Never throws.
async function placeCraftingTable(bot) {
    for (const p of tableCells(bot)) {
        if (bot.interrupt_code)
            return null;
        try {
            await placeBlock(bot, 'crafting_table', p.x, p.y, p.z);
        } catch (err) {
            // the next cell
        }
        const block = bot.blockAt(p);
        if (block?.name === 'crafting_table')
            return block;
    }
    return null;
}

export async function wait(bot, milliseconds) {
    /**
     * Waits for the given number of milliseconds.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} milliseconds, the number of milliseconds to wait.
     * @returns {Promise<boolean>} true if the wait was successful, false otherwise.
     * @example
     * await skills.wait(bot, 1000);
     **/
    // setTimeout is disabled to prevent unawaited code, so this is a safe alternative that enables interrupts
    let timeLeft = milliseconds;
    let startTime = Date.now();
    
    while (timeLeft > 0) {
        if (bot.interrupt_code) return false;
        
        let waitTime = Math.min(2000, timeLeft);
        await new Promise(resolve => setTimeout(resolve, waitTime));
        
        let elapsed = Date.now() - startTime;
        timeLeft = milliseconds - elapsed;
    }
    return true;
}

export async function smeltItem(bot, itemName, num=1) {
    /**
     * Puts 1 coal in furnace and smelts the given item name, waits until the furnace runs out of fuel or input items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item name to smelt. Ores must contain "raw" like raw_iron.
     * @param {number} num, the number of items to smelt. Defaults to 1.
     * @returns {Promise<boolean>} true if the item was smelted, false otherwise. Fail
     * @example
     * await skills.smeltItem(bot, "raw_iron");
     * await skills.smeltItem(bot, "beef");
     **/

    if (!mc.isSmeltable(itemName)) {
        log(bot, `Cannot smelt ${itemName}. Hint: make sure you are smelting the 'raw' item.`);
        return false;
    }

    let placedFurnace = false;
    let furnaceBlock = undefined;
    const furnaceRange = 16;
    furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
    if (!furnaceBlock){
        // Try to place furnace
        let hasFurnace = world.getInventoryCounts(bot)['furnace'] > 0;
        if (hasFurnace) {
            let pos = world.getNearestFreeSpace(bot, 1, furnaceRange);
            await placeBlock(bot, 'furnace', pos.x, pos.y, pos.z);
            furnaceBlock = world.getNearestBlock(bot, 'furnace', furnaceRange);
            placedFurnace = true;
        }
    }
    if (!furnaceBlock){
        log(bot, `There is no furnace nearby and you have no furnace.`)
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        await goToNearestBlock(bot, 'furnace', 4, furnaceRange);
    }
    bot.modes.pause('unstuck');
    await bot.lookAt(furnaceBlock.position);

    console.log('smelting...');
    const furnace = await bot.openFurnace(furnaceBlock);
    // check if the furnace is already smelting something
    let input_item = furnace.inputItem();
    if (input_item && input_item.type !== mc.getItemId(itemName) && input_item.count > 0) {
        // TODO: check if furnace is currently burning fuel. furnace.fuel is always null, I think there is a bug.
        // This only checks if the furnace has an input item, but it may not be smelting it and should be cleared.
        log(bot, `The furnace is currently smelting ${mc.getItemName(input_item.type)}.`);
        if (placedFurnace)
            await collectBlock(bot, 'furnace', 1);
        return false;
    }
    // check if the bot has enough items to smelt
    let inv_counts = world.getInventoryCounts(bot);
    if (!inv_counts[itemName] || inv_counts[itemName] < num) {
        log(bot, `You do not have enough ${itemName} to smelt.`);
        if (placedFurnace)
            await collectBlock(bot, 'furnace', 1);
        return false;
    }

    // fuel the furnace
    if (!furnace.fuelItem()) {
        let fuel = mc.getSmeltingFuel(bot);
        if (!fuel) {
            log(bot, `You have no fuel to smelt ${itemName}, you need coal, charcoal, or wood.`);
            if (placedFurnace)
                await collectBlock(bot, 'furnace', 1);
            return false;
        }
        log(bot, `Using ${fuel.name} as fuel.`);

        const put_fuel = Math.ceil(num / mc.getFuelSmeltOutput(fuel.name));

        if (fuel.count < put_fuel) {
            log(bot, `You don't have enough ${fuel.name} to smelt ${num} ${itemName}; you need ${put_fuel}.`);
            if (placedFurnace)
                await collectBlock(bot, 'furnace', 1);
            return false;
        }
        await furnace.putFuel(fuel.type, null, put_fuel);
        log(bot, `Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`);
        console.log(`Added ${put_fuel} ${mc.getItemName(fuel.type)} to furnace fuel.`)
    }
    // v0.1.4.8 (B6, T6): what lay in the output slot before is taken out first, so the count below is
    // what this smelt made (it said "got 4 charcoal" for charcoal of an earlier smelt)
    if (furnace.outputItem()) {
        const earlier = await furnace.takeOutput();
        if (earlier)
            log(bot, `Took ${earlier.count} ${mc.getItemName(earlier.type)} that was already in the furnace.`);
    }
    // put the items in the furnace
    await furnace.putInput(mc.getItemId(itemName), null, num);
    // wait for the items to smelt
    let total = 0;
    let smelted_item = null;
    await new Promise(resolve => setTimeout(resolve, 200));
    let last_collected = Date.now();
    while (total < num) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (furnace.outputItem()) {
            smelted_item = await furnace.takeOutput();
            if (smelted_item) {
                total += smelted_item.count;
                last_collected = Date.now();
            }
        }
        if (Date.now() - last_collected > 11000) {
            break; // if nothing has been collected in 11 seconds, stop
        }
        if (bot.interrupt_code) {
            break;
        }
    }
    // take all remaining in input/fuel slots
    if (furnace.inputItem()) {
        await furnace.takeInput();
    }
    if (furnace.fuelItem()) {
        await furnace.takeFuel();
    }

    await bot.closeWindow(furnace);

    if (placedFurnace) {
        await collectBlock(bot, 'furnace', 1);
    }
    if (total === 0) {
        log(bot, `Failed to smelt ${itemName}.`);
        return false;
    }
    if (total < num) {
        log(bot, `Only smelted ${total} ${mc.getItemName(smelted_item.type)}.`);
        return false;
    }
    log(bot, `Successfully smelted ${itemName}, got ${total} ${mc.getItemName(smelted_item.type)}.`);
    return true;
}

export async function clearNearestFurnace(bot) {
    /**
     * Clears the nearest furnace of all items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the furnace was cleared, false otherwise.
     * @example
     * await skills.clearNearestFurnace(bot);
     **/
    let furnaceBlock = world.getNearestBlock(bot, 'furnace', 32);
    if (!furnaceBlock) {
        log(bot, `No furnace nearby to clear.`);
        return false;
    }
    if (bot.entity.position.distanceTo(furnaceBlock.position) > 4) {
        await goToNearestBlock(bot, 'furnace', 4, 32);
    }

    console.log('clearing furnace...');
    const furnace = await bot.openFurnace(furnaceBlock);
    console.log('opened furnace...')
    // take the items out of the furnace
    let smelted_item, intput_item, fuel_item;
    if (furnace.outputItem())
        smelted_item = await furnace.takeOutput();
    if (furnace.inputItem())
        intput_item = await furnace.takeInput();
    if (furnace.fuelItem())
        fuel_item = await furnace.takeFuel();
    console.log(smelted_item, intput_item, fuel_item)
    let smelted_name = smelted_item ? `${smelted_item.count} ${smelted_item.name}` : `0 smelted items`;
    let input_name = intput_item ? `${intput_item.count} ${intput_item.name}` : `0 input items`;
    let fuel_name = fuel_item ? `${fuel_item.count} ${fuel_item.name}` : `0 fuel items`;
    log(bot, `Cleared furnace, received ${smelted_name}, ${input_name}, and ${fuel_name}.`);
    return true;

}


export async function attackNearest(bot, mobType, kill=true) {
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} mobType, the type of mob to attack.
     * @param {boolean} kill, whether or not to continue attacking until the mob is dead. Defaults to true.
     * @returns {Promise<boolean>} true if the mob was attacked, false if the mob type was not found.
     * @example
     * await skills.attackNearest(bot, "zombie", true);
     **/
    bot.modes.pause('cowardice');
    if (mobType === 'drowned' || mobType === 'cod' || mobType === 'salmon' || mobType === 'tropical_fish' || mobType === 'squid')
        bot.modes.pause('self_preservation'); // so it can go underwater. TODO: have an drowning mode so we don't turn off all self_preservation
    const mob = world.getNearbyEntities(bot, 24).find(entity => entity.name === mobType);
    if (mob) {
        return await attackEntity(bot, mob, kill);
    }
    log(bot, 'Could not find any '+mobType+' to attack.');
    return false;
}

export async function attackEntity(bot, entity, kill=true) {
    /**
     * Attack mob of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to attack.
     * @returns {Promise<boolean>} true if the entity was attacked, false if interrupted
     * @example
     * await skills.attackEntity(bot, entity);
     **/

    let pos = entity.position;
    await equipHighestAttack(bot)

    if (!kill) {
        if (bot.entity.position.distanceTo(pos) > 5) {
            console.log('moving to mob...')
            await goToPosition(bot, pos.x, pos.y, pos.z);
        }
        console.log('attacking mob...')
        await bot.attack(entity);
    }
    else {
        const bagBefore = bagCounts(bot); // P-26: the text counts what the bag gained
        bot.pvp.attack(entity);
        while (world.getNearbyEntities(bot, 24).includes(entity)) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            if (bot.interrupt_code) {
                bot.pvp.stop();
                return false;
            }
        }
        const diedAt = Date.now();
        log(bot, `Successfully killed ${entity.name}.`);
        // v0.1.4.14 (P-26, the play of 2026-11-09): the drops from the stands of pickupStands for up to 3 s after the death
        // (wool and mutton were lost in 5 of 9 sheep kills: the old walk stopped outside the pickup box, and a drop lands late)
        await pickUpKillDrops(bot, entity.position ?? pos, diedAt, bagBefore);
        return true;
    }
}

// P-26: the drops of a kill. For up to 3 s after the death (KILL_DROP_RULES.windowMs: a drop lands late) every dropped
// item within 4 blocks of where the mob died is taken from a stand of pickupStands (pickUpAt), each once; the items the
// drop watch leaves alone (the bot's own toss, a player's death drops) are left. Then `Picked up N items.` with what the
// bag gained. Never throws.
async function pickUpKillDrops(bot, where, diedAt, bagBefore) {
    const tried = new Set();
    try {
        const end = diedAt + KILL_DROP_RULES.windowMs;
        const center = where && Number.isFinite(where.x) ? new Vec3(where.x, where.y, where.z) : bot.entity.position.clone();
        for (;;) {
            if (bot.interrupt_code)
                break;
            const drop = nearestDropAround(bot, center, KILL_DROP_RULES.range, tried);
            if (!drop) {
                if (Date.now() >= end)
                    break;
                await new Promise(resolve => setTimeout(resolve, 200));
                continue;
            }
            tried.add(drop.id);
            const gone = () => (bot.entities?.[drop.id] ? 0 : 1);
            await pickUpAt(bot, () => (gone() ? null : bot.entities[drop.id].position), gone, droppedItemOf(drop)?.name ?? 'item');
        }
    } catch (err) {
        // what was picked up is counted below
    }
    log(bot, `Picked up ${bagGain(bagBefore, bagCounts(bot))} items.`);
}

// The nearest dropped item within `range` of `center` that is not in `tried` and not left alone by the drop watch, or null.
function nearestDropAround(bot, center, range, tried) {
    try {
        let best = null;
        for (const entity of Object.values(bot.entities ?? {})) {
            if (entity?.name !== 'item' || !entity.position || tried.has(entity.id) || entity.position.distanceTo(center) > range)
                continue;
            let leave = false;
            try {
                leave = leftAlone(bot, entity) !== null;
            } catch (err) {
                leave = false;
            }
            if (leave)
                continue;
            if (!best || entity.position.distanceTo(center) < best.position.distanceTo(center))
                best = entity;
        }
        return best;
    } catch (err) {
        return null;
    }
}

// The counts of the bag from its stacks (bot.inventory.items() and the off-hand), for a gain; {} when it cannot be read.
function bagCounts(bot) {
    const out = {};
    try {
        for (const item of bot.inventory?.items?.() ?? [])
            if (typeof item?.name === 'string' && Number.isFinite(item.count))
                out[item.name] = (out[item.name] ?? 0) + item.count;
        const off = world.getOffhandItem(bot);
        if (typeof off?.name === 'string' && Number.isFinite(off.count))
            out[off.name] = (out[off.name] ?? 0) + off.count;
    } catch (err) {
        // what was counted stands
    }
    return out;
}

// The items the bag gained between two bagCounts, all kinds together.
function bagGain(before, after) {
    try {
        return Object.values(world.getInventoryGain(before, after)).reduce((n, count) => n + count, 0);
    } catch (err) {
        return 0;
    }
}

export async function defendSelf(bot, range=9, filter=null) {
    /**
     * Defend yourself from all nearby hostile mobs until there are no more.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} range, the range to look for mobs. Defaults to 8.
     * @returns {Promise<boolean>} true if the bot found any enemies and has killed them, false if no entities were found.
     * @example
     * await skills.defendSelf(bot);
     * **/
    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    let attacked = false;
    // filter: the mode self_defense leaves out mobs that another mode handles (creepers, v0.1.4.6)
    const isTarget = entity => mc.isHostile(entity) && (!filter || filter(entity));
    let enemy = world.getNearestEntityWhere(bot, isTarget, range);
    while (enemy) {
        await equipHighestAttack(bot);
        if (bot.entity.position.distanceTo(enemy.position) >= 4 && enemy.name !== 'creeper' && enemy.name !== 'phantom') {
            try {
                bot.pathfinder.setMovements(new pf.Movements(bot));
                await bot.pathfinder.goto(new pf.goals.GoalFollow(enemy, 3.5), true);
            } catch (err) {/* might error if entity dies, ignore */}
        }
        if (bot.entity.position.distanceTo(enemy.position) <= 2) {
            try {
                bot.pathfinder.setMovements(new pf.Movements(bot));
                let inverted_goal = new pf.goals.GoalInvert(new pf.goals.GoalFollow(enemy, 2));
                await bot.pathfinder.goto(inverted_goal, true);
            } catch (err) {/* might error if entity dies, ignore */}
        }
        bot.pvp.attack(enemy);
        attacked = true;
        await new Promise(resolve => setTimeout(resolve, 500));
        enemy = world.getNearestEntityWhere(bot, isTarget, range);
        if (bot.interrupt_code) {
            bot.pvp.stop();
            return false;
        }
    }
    bot.pvp.stop();
    if (attacked)
        log(bot, `Successfully defended self.`);
    else
        log(bot, `No enemies nearby to defend self from.`);
    return attacked;
}



export async function collectBlock(bot, blockType, num=1, exclude=null) {
    /**
     * Collect one of the given block type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to collect.
     * @param {number} num, the number of blocks to collect. Defaults to 1.
     * @param {list} exclude, a list of positions to exclude from the search. Defaults to null.
     * @returns {Promise<boolean>} true if the block was collected, false if the block type was not found.
     * @example
     * await skills.collectBlock(bot, "oak_log");
     **/
    if (num < 1) {
        log(bot, `Invalid number of blocks to collect: ${num}.`);
        return false;
    }
    let blocktypes = [blockType];
    if (blockType === 'coal' || blockType === 'diamond' || blockType === 'emerald' || blockType === 'iron' || blockType === 'gold' || blockType === 'lapis_lazuli' || blockType === 'redstone')
        blocktypes.push(blockType+'_ore');
    if (blockType.endsWith('ore'))
        blocktypes.push('deepslate_'+blockType);
    if (blockType === 'dirt')
        blocktypes.push('grass_block');
    if (blockType === 'cobblestone')
        blocktypes.push('stone');

    // v0.1.4.8, fix round (X11): never more blocks than asked. !collectBlocks("oak_fence", 3) broke 4
    // posts: the path search of the collect plugin dug through a post on its way to a dropped item. The
    // blocks of the asked types that break are counted from the block updates, and once the block it
    // collects is broken, the path search of the collect plugin (the walk to the drops) may not break
    // another block of these types. On the way to the block it may, as before: dirt, stone and ore lie
    // behind blocks of their own kind (the rule for the whole walk made !collectBlocks("dirt") slow).
    const target = { pos: null, broken: false };
    const breaks = watchBreaks(bot, blocktypes, target);
    const releaseTargets = keepOtherTargets(bot, blocktypes, target);
    try {
        // F10: the context of the cave rule (bot.caveContext: areas, mines, the mining pack, say), set by !collectBlocks of
        // actions.js; the signature of collectBlock stays as the model's code uses it
        return await collectBlocks(bot, blockType, num, exclude, blocktypes, breaks, target, bot.caveContext ?? null);
    } finally {
        releaseTargets();
        breaks.stop();
    }
}

// v0.1.4.16 (F10, the owner's rule of 2026-11-12): a block order is never refused for a cave. The candidates of a search are
// ordered, the blocks outside caves first (inCave), and when the next block to take is the first one in a cave the bot says
// once per command `The <type> is in a cave; I go carefully.` (ctx.say, the output and the console) and collects it.
const CAVE_CANDIDATES = 32; // the nearest candidates of a search that are ordered by the cave rule

export function caveCarefulText(blockType) {
    /**
     * The line said once per !collectBlocks when the next block to take is the first one in a cave (v0.1.4.16, F10).
     * @param {string} blockType, the block type of the order.
     * @returns {string} `The stone is in a cave; I go carefully.`
     * @example
     * skills.caveCarefulText('stone');
     **/
    return `The ${blockType} is in a cave; I go carefully.`;
}

// v0.1.4.16 (T4's W133 rerun, the lead's decision in the spirit of the owner's "no refusal" and "I go carefully"): a target in
// a cave may be reached with a fall of up to CAVE_DROP blocks (the path search's own measure; elsewhere its default of 4 holds)
// while the bot's health is CAVE_DROP_HEALTH or more (a fall of 5 costs 2 of 20). Lower, or when the path search finds no way
// even so, the command leaves the cave's blocks with caveLeaveText and goes on with the others. A path search that found no
// way is never echoed raw (noWayToBlockText).
const CAVE_DROP = 5;
const CAVE_DROP_HEALTH = 12;

// `The granite in the cave is too far down to reach safely; I leave it.`
function caveLeaveText(blockType) {
    return `The ${blockType} in the cave is too far down to reach safely; I leave it.`;
}

// `I found no way to the granite at (472, 49, 1).` (noWayText of way_logic.js is the long walk's)
function noWayToBlockText(blockType, pos) {
    return `I found no way to the ${blockType} at (${pos.x}, ${pos.y}, ${pos.z}).`;
}

// The path search found no way (mineflayer-pathfinder's goto: Timeout `Took to long to decide path to goal!`, NoPath).
function isNoPathError(err) {
    return err?.name === 'Timeout' || err?.name === 'NoPath' || /Took to long to decide path to goal|No path to the goal/.test(String(err?.message ?? err));
}

// True unless the bot's health is known and under CAVE_DROP_HEALTH.
function healthAllowsCaveDrop(bot) {
    const health = bot?.health;
    return !(typeof health === 'number' && Number.isFinite(health) && health < CAVE_DROP_HEALTH);
}

// The collect plugin's movements (its path search) allow the fall of CAVE_DROP while one cave target is collected; returns the
// function that puts the old value back. Nothing changes without those movements.
function allowCaveDrop(bot) {
    const movements = bot?.collectBlock?.movements;
    if (!movements || typeof movements !== 'object')
        return () => {};
    const before = movements.maxDropDown;
    movements.maxDropDown = Math.max(Number.isFinite(before) ? before : 0, CAVE_DROP);
    return () => {
        movements.maxDropDown = before;
    };
}

async function collectBlocks(bot, blockType, num, exclude, blocktypes, breaks, target, ctx = null) {
    const isLiquid = blockType === 'lava' || blockType === 'water';

    let collected = 0;
    const brokenNames = {}; // v0.1.4.8 (B1, F4): the broken blocks by name
    const invBefore = inventoryCounts(bot);
    let caveSaid = false; // F10: the cave line once per command
    let caveLeft = false; // v0.1.4.16: the cave's blocks are left for this command (caveLeaveText, said once)
    const leaveCave = (p) => {
        if (caveLeft)
            return;
        caveLeft = true;
        const line = caveLeaveText(blockType);
        console.log(`Caves: the ${blockType} in a cave at (${p.x}, ${p.y}, ${p.z}) is left: ${line} (health ${bot.health})`);
        log(bot, line);
        try {
            ctx?.say?.(line);
        } catch (err) {
            // the line is in the output all the same
        }
    };

    // v0.1.4.9 (C1): an ore is a candidate only when it is in sight (ore_sight_logic.js): with
    // ore_sense_range 0 a face in the open, with 3 an open cell within 3 blocks. A cell dug in this call
    // is open. Also without the mining pack: it is a property of the setting.
    const sight = sightRange(currentSetting('ore_sense_range'));
    const dug = new Set(); // "x,y,z" of the blocks collected in this call
    const dugHere = { has: (key) => dug.has(key) || breaks.has(key) };
    let names = new Map(); // "x,y,z" -> name, read once per search
    let hidden = 0; // ores out of sight in the last search
    let hiddenNear = null; // the name of one of them within 16 blocks
    let outOfSight = false;
    const readName = (x, y, z) => {
        const key = `${x},${y},${z}`;
        if (names.has(key))
            return names.get(key);
        let name = null;
        try {
            const b = bot.blockAt(new Vec3(x, y, z));
            name = typeof b?.name === 'string' ? b.name : null;
        } catch (err) {
            name = null; // not loaded: rock
        }
        names.set(key, name);
        return name;
    };
    const isNear = (p) => {
        try {
            const me = bot.entity.position; // the distance of findBlocks: from the block of the bot
            return Math.hypot(p.x - Math.floor(me.x), p.y - Math.floor(me.y), p.z - Math.floor(me.z)) <= SIGHT_TEXT_DISTANCE;
        } catch (err) {
            return false;
        }
    };
    const inSight = (block) => {
        const p = block.position;
        if (!p)
            return true; // the palette of a section (findBlocks): any block of the type may be in sight
        if (oreInSight(readName, p, sight, dugHere))
            return true;
        hidden++;
        if (hiddenNear === null && isNear(p))
            hiddenNear = block.name;
        return false;
    };

    const movements = new pf.Movements(bot);
    movements.dontMineUnderFallingBlock = false;
    movements.dontCreateFlow = true;

    // Blocks to ignore safety for, usually next to lava/water
    const unsafeBlocks = ['obsidian'];

    // With protected areas (bot.areaGuard), a block the guard does not allow is no candidate.
    const guard = bot.areaGuard;
    let range = 64;
    let refused = 0;
    let refusedBuilt = 0;
    let refusal = null; // the first refusal of the last search: its text is the answer when every candidate is refused
    let refusedAll = false;
    // v0.1.4.14 (the owner's play of 2026-11-07): a container is a candidate only when the bot placed it (the placed blocks
    // of v0.1.4.8 D4, bot.areaGuard.placedByBot); one it did not place is never broken. A block the safety of the path
    // search refuses is remembered, so the answer names it instead of "No chest nearby to collect."
    let notMine = null; // the first container of the kind the bot did not place
    let unsafe = null; // the first block of the kind the path search keeps safe: { name, pos, why }
    let containerStop = false;
    // v0.1.4.14 (P-20, the play of 2026-11-09): the blocks this call dug and counted, "x,y,z" -> { name, pos }; the count of
    // the answer is of the blocks that are gone, never of the attempts ("I broke 2 black_bed" while the bed stood)
    const attempted = new Map();
    let stood = null; // the first dug block that did not break: the server kept it
    const guardAllows = (block) => {
        let allowed = true;
        try {
            // v0.1.4.8 (B1, P1): the guard of v0.1.4.8 tells the reason, also for a block that players
            // build with outside of every area. The guard of v0.1.4.7 has canBreak only.
            if (guard && typeof guard.refusal === 'function') {
                const r = guard.refusal(block.position, 'break');
                if (r) {
                    allowed = false;
                    refusal = refusal ?? r;
                    if (r.reason === 'built_block')
                        refusedBuilt++;
                }
            }
            else
                allowed = !guard || guard.canBreak(block) !== false;
            // Nor is a block with a block of a building above it, such as the ground under the floor of
            // a house: the way to it leads through the floor (v0.1.4.6, Amendment 2 F4). Only blocks that
            // are not air and lie in an area of type building count (v0.1.4.7, Amendment 2 I5): the air
            // above a crop in a farm does not.
            if (allowed && guard && typeof guard.inBuilding === 'function') {
                for (let dy = 1; dy <= 8; dy++) {
                    const above = bot.blockAt(block.position.offset(0, dy, 0));
                    if (!above)
                        break;
                    if (!['air', 'cave_air', 'void_air'].includes(above.name) && guard.inBuilding(above.position)) {
                        allowed = false;
                        break;
                    }
                }
            }
        } catch (err) {
            allowed = true; // bot.dig is guarded as well
        }
        if (!allowed)
            refused++;
        return allowed;
    };

    for (let i=0; i<num; i++) {
        // X11: the loop ends when the gain reached the number or the number of broken blocks reached it
        if (Math.max(collected, breaks.count()) >= num || gainOf(invBefore, inventoryCounts(bot), [blockType, ...blocktypes]) >= num)
            break;
        refused = 0;
        refusedBuilt = 0;
        refusal = null;
        notMine = null;
        unsafe = null;
        names = new Map();
        hidden = 0;
        hiddenNear = null;
        let blocks = world.getNearestBlocksWhere(bot, block => {
            if (!blocktypes.includes(block.name)) {
                return false;
            }
            if (exclude) {
                for (let position of exclude) {
                    if (block.position.x === position.x && block.position.y === position.y && block.position.z === position.z) {
                        return false;
                    }
                }
            }
            if (isLiquid) {
                // collect only source blocks
                return block.metadata === 0 && guardAllows(block);
            }
            if (isOreName(block.name) && !inSight(block)) {
                return false; // v0.1.4.9 (C1): inside the rock, no candidate
            }

            if (isContainerName(block.name)) {
                if (!block.position)
                    return true; // the palette of a section
                if (!placedByBot(bot, block.position)) {
                    notMine = notMine ?? block;
                    return false; // v0.1.4.14: never a container the bot did not place
                }
                return guardAllows(block); // the path search keeps chests: the bot opens and breaks its own by hand
            }
            if (movements.safeToBreak(block) || unsafeBlocks.includes(block.name))
                return guardAllows(block);
            if (block.position && unsafe === null)
                unsafe = { name: block.name, pos: block.position, why: unsafeWhy(bot, movements, block) };
            return false;
        }, range, CAVE_CANDIDATES);
        // F10: the blocks outside caves first; the first block taken in a cave is said once (never refused). v0.1.4.16: once the
        // cave's blocks are left (caveLeft) they are no candidates for the rest of the command
        if (blocks.length > 1 || caveLeft) {
            const outside = blocks.filter(b => !b?.position || !inCave(bot, b.position, ctx));
            if (outside.length > 0 || caveLeft)
                blocks = outside;
        }
        if (blocks.length === 0 && caveLeft)
            break; // the line of the cave says why; no "No granite nearby"
        // v0.1.4.16: with health under 12 the fall into the cave is too much: the cave's blocks are left, the others go on
        if (blocks.length > 0 && blocks[0]?.position && !healthAllowsCaveDrop(bot) && inCave(bot, blocks[0].position, ctx)) {
            leaveCave(blocks[0].position);
            i--;
            continue;
        }
        if (blocks.length > 0 && !caveSaid && blocks[0]?.position && inCave(bot, blocks[0].position, ctx)) {
            caveSaid = true;
            const p = blocks[0].position;
            const line = caveCarefulText(blockType);
            console.log(`Caves: the first ${blockType} to take is in a cave at (${p.x}, ${p.y}, ${p.z}): ${line}`);
            log(bot, line);
            try {
                ctx?.say?.(line);
            } catch (err) {
                // the line is in the output all the same
            }
        }

        // Blocks that players build with are refused everywhere: a wider search does not help (v0.1.4.8)
        if (blocks.length === 0 && refused > 0 && refusedBuilt === 0 && range === 64) {
            log(bot, `All ${blockType} blocks nearby belong to a protected area. I look for others farther away.`);
            range *= 2; // once
            i--;
            continue;
        }
        if (blocks.length === 0) {
            if (refused > 0 && refusal) {
                // v0.1.4.8 (B1): every candidate was refused, the text of the guard says why. v0.1.4.14 (P-20): a block somebody
                // else built, on an order nobody typed (the supervisor's run, the model's), gets notPlacedText; a block the
                // bot placed itself is no built block for the guard (placedByBot), so it is collected on any order
                log(bot, refusal.reason === 'built_block' ? notPlacedText(blockType) : refusalText(refusal, `I may not break the ${blockType} nearby.`));
                refusedAll = true;
            }
            else if (hidden > 0) {
                // v0.1.4.9 (C1): every candidate is out of sight
                log(bot, outOfSightText(blockType, { ore: oreKind(hiddenNear), near: hiddenNear !== null, mining: currentSetting('mining_pack') === true }));
                outOfSight = true;
            }
            else if (collected === 0 && notMine) {
                log(bot, notMineText(notMine.name)); // v0.1.4.14
                containerStop = true;
            }
            else if (collected === 0 && unsafe) {
                log(bot, unsafeBlockText(unsafe.name, unsafe.pos, unsafe.why)); // v0.1.4.14: which block and why
                containerStop = true;
            }
            else if (collected === 0)
                log(bot, `No ${blockType} nearby to collect.`);
            else
                log(bot, `No more ${blockType} nearby to collect.`);
            break;
        }
        const block = blocks[0];
        if (isContainerName(block.name)) {
            // v0.1.4.14: the bot's own container, by hand: walk to it, look into it, break it only when it is empty
            const own = await collectOwnContainer(bot, block);
            if (!own.ok) {
                log(bot, own.text);
                containerStop = true;
                break;
            }
            collected++;
            brokenNames[block.name] = (brokenNames[block.name] ?? 0) + 1;
            const cell = `${block.position.x},${block.position.y},${block.position.z}`;
            dug.add(cell);
            attempted.set(cell, { key: cell, name: block.name, pos: block.position });
            if (bot.interrupt_code)
                break;
            continue;
        }
        // P-20: a block the server put back after its dig is the nearest candidate again and is dug once more, within the
        // number asked (X11), as before; attempted keeps every cell dug, and the count after the loop is of the cells whose
        // block is gone
        const key = `${block.position.x},${block.position.y},${block.position.z}`;
        target.pos = block.position; // X11: after this block broke, the walk to its drops breaks no block of these types
        target.broken = false;
        await bot.tool.equipForBlock(block);
        if (isLiquid) {
            const bucket = bot.inventory.findInventoryItem('bucket');
            if (!bucket) {
                log(bot, `Don't have bucket to harvest ${blockType}.`);
                return false;
            }
            await bot.equip(bucket, 'hand');
        }
        const itemId = bot.heldItem ? bot.heldItem.type : null
        if (!block.canHarvest(itemId)) {
            log(bot, `Don't have right tools to harvest ${blockType}.`);
            return false;
        }
        // v0.1.4.16: a target in a cave: the path search may fall up to CAVE_DROP blocks for it (health is checked above)
        const caveTarget = !isLiquid && inCave(bot, block.position, ctx);
        const dropBack = caveTarget ? allowCaveDrop(bot) : () => {};
        try {
            let success = false;
            if (isLiquid) {
                success = await useToolOnBlock(bot, 'bucket', block);
            }
            else if (mc.mustCollectManually(blockType)) {
                await goToPosition(bot, block.position.x, block.position.y, block.position.z, 2);
                if (bot.interrupt_code)
                    break; // v0.1.4.8 (B3): the walk was stopped, no dig from afar
                await bot.dig(block);
                await pickupNearbyItems(bot);
                success = true;
            }
            else {
                await bot.collectBlock.collect(block);
                success = true;
            }
            if (success) {
                collected++;
                brokenNames[block.name] = (brokenNames[block.name] ?? 0) + 1;
                dug.add(key);
                attempted.set(key, { key, name: block.name, pos: block.position });
            }
            await autoLight(bot);
        }
        catch (err) {
            if (err.name === 'NoChests') {
                log(bot, `Failed to collect ${blockType}: Inventory full, no place to deposit.`);
                break;
            }
            else if (isNoPathError(err) && !bot.interrupt_code) {
                // v0.1.4.16: never the path search's raw text. A target in a cave with no way even with the fall allowed: the
                // cave's blocks are left for this command and the others go on (the attempt is not counted)
                console.log(`Collect: no way to the ${block.name} at (${block.position.x}, ${block.position.y}, ${block.position.z}): ${err}`);
                if (caveTarget) {
                    leaveCave(block.position);
                    i--;
                    continue;
                }
                log(bot, noWayToBlockText(blockType, block.position));
                continue;
            }
            else {
                log(bot, `Failed to collect ${blockType}: ${err}.`);
                if (bot.interrupt_code)
                    break; // v0.1.4.8 (B3): a stopped action does not go on with the next block
                continue;
            }
        }
        finally {
            dropBack();
        }
        
        if (bot.interrupt_code)
            break;  
    }
    if (refusedAll && collected === 0)
        return false; // v0.1.4.8 (B1): the text of the guard is the whole answer
    if (containerStop && collected === 0)
        return false; // v0.1.4.14: the text of the container (or of the refused block) is the whole answer
    if (outOfSight && collected === 0 && breaks.count() === 0)
        return false; // v0.1.4.9 (C1): nothing broke, the text of the sight is the whole answer
    // P-20: the own count is of the cells dug whose block is gone, never of the attempts: a block that came back after its
    // dig (the server refused it; mineflayer resolves the dig all the same) is not broken, and a cell dug twice counts once.
    // A short settle first, so that the server's correction of the last dig has arrived.
    if (attempted.size > 0 && breaks.listening())
        await new Promise(resolve => setTimeout(resolve, BREAK_SETTLE_MS));
    if (attempted.size > 0) {
        collected = 0;
        for (const name of Object.keys(brokenNames))
            delete brokenNames[name];
        for (const a of attempted.values()) {
            if (breaks.cameBack(a.key)) {
                stood = stood ?? a;
                continue;
            }
            collected++;
            brokenNames[a.name] = (brokenNames[a.name] ?? 0) + 1;
        }
    }
    // v0.1.4.16 (T4's W133 rerun: `I broke 1 granite` while nothing broke on the server): the count is the bot's own (P-20);
    // the block updates only check it and never raise it (a block that only left the bot's view counted as broken)
    noteUncountedBreaks(brokenNames, breaks.names());
    const result = await collectResult(bot, blockType, brokenNames, collected, invBefore, stood);
    log(bot, result.text);
    return result.got;
}

// v0.1.4.14: true when the bot placed the block at `pos` itself (the placed blocks of v0.1.4.8 D4, kept by the guard of
// protected areas); false without the guard. Never throws.
function placedByBot(bot, pos) {
    try {
        return bot.areaGuard?.placedByBot?.(pos) === true;
    } catch (err) {
        return false;
    }
}

// v0.1.4.14: why the path search keeps a block: `never` (its list of blocks never broken), `liquid` (water or lava beside
// or above would flow in), else `unsafe`.
function unsafeWhy(bot, movements, block) {
    try {
        if (movements?.blocksCantBreak?.has?.(block.type))
            return 'never';
        for (const [dx, dy, dz] of [[0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]) {
            const near = bot.blockAt(block.position.offset(dx, dy, dz));
            if (near && (near.name === 'water' || near.name === 'lava'))
                return 'liquid';
        }
    } catch (err) {
        // unknown
    }
    return 'unsafe';
}

// v0.1.4.14: collects a container the bot placed: it walks within 2 blocks, opens it and counts what it holds; an empty
// one is broken and its item picked up, one that holds items is left with containerFullText. { ok, text }. Never throws.
async function collectOwnContainer(bot, block) {
    const p = block.position;
    try {
        if (!placedByBot(bot, p))
            return { ok: false, text: notMineText(block.name) };
        await goToPosition(bot, p.x, p.y, p.z, 2);
        if (bot.interrupt_code)
            return { ok: false, text: `I stopped before the ${block.name} at (${p.x}, ${p.y}, ${p.z}).` };
        const here = bot.blockAt(p);
        if (!here || here.name !== block.name)
            return { ok: false, text: `The ${block.name} at (${p.x}, ${p.y}, ${p.z}) is gone.` };
        let count = 0;
        let window = null;
        try {
            window = await bot.openContainer(here);
            for (const item of window.containerItems?.() ?? [])
                count += Number.isFinite(item?.count) ? item.count : 1;
        } catch (err) {
            return { ok: false, text: `I could not look into the ${block.name} at (${p.x}, ${p.y}, ${p.z}), so I do not break it: ${err?.message ?? err}.` };
        } finally {
            try {
                window?.close?.();
            } catch (err) {
                // closed already
            }
        }
        if (count > 0)
            return { ok: false, text: containerFullText(block.name, p, count) };
        try {
            await bot.tool?.equipForBlock?.(here);
        } catch (err) {
            // the hand breaks a chest too
        }
        await bot.dig(here);
        // v0.1.4.14 (W122, "I broke 1 chest and got nothing"): the item of the chest from a stand of pickupStands (a leaf
        // at head height over the drop, or a drop that rolled), then the old pickup for whatever is left
        const item = here.name; // the item of a chest, a barrel or a copper chest has the name of its block
        const start = Date.now();
        while (!groundItemAt(bot, item) && Date.now() - start < 1000)
            await new Promise(resolve => setTimeout(resolve, 100));
        if ((await pickUpDrop(bot, item)) === 0)
            await pickupNearbyItems(bot);
        return { ok: true, text: '' };
    } catch (err) {
        return { ok: false, text: `Failed to collect ${block.name}: ${err?.message ?? err}.` };
    }
}

// v0.1.4.8, fix round (X11): the blocks of the given types that break within 8 blocks of the bot while
// collectBlock runs, seen in the block updates of mineflayer: the digs of collectBlock and those of the
// path search on its way. A block that comes back (the server refused the dig) is taken off again.
const BREAK_WATCH_RANGE = 8;
const BREAK_SETTLE_MS = 300; // v0.1.4.14 (P-20): the server's answer to the last dig arrives within this

function watchBreaks(bot, blocktypes, target = {}) {
    const broken = new Map(); // "x,y,z" -> name
    const returned = new Set(); // P-20: the cells whose block came back after a break (the server refused the dig)
    const onUpdate = (oldBlock, newBlock) => {
        try {
            const p = newBlock?.position ?? oldBlock?.position;
            if (!p)
                return;
            const key = `${p.x},${p.y},${p.z}`;
            if (newBlock && blocktypes.includes(newBlock.name)) {
                if (broken.delete(key))
                    returned.add(key);
            }
            else if (oldBlock && blocktypes.includes(oldBlock.name) && bot.entity.position.distanceTo(p) <= BREAK_WATCH_RANGE) {
                broken.set(key, oldBlock.name);
                returned.delete(key);
                const t = target.pos;
                if (t && t.x === p.x && t.y === p.y && t.z === p.z)
                    target.broken = true;
            }
        } catch (err) {
            // not counted
        }
    };
    let listening = false;
    try {
        if (typeof bot.on === 'function' && typeof bot.removeListener === 'function') {
            bot.on('blockUpdate', onUpdate);
            listening = true;
        }
    } catch (err) {
        listening = false; // the own count of collectBlock decides alone
    }
    return {
        count: () => broken.size,
        has: (key) => broken.has(key), // v0.1.4.9 (C1): a cell dug in this call is open for the sight of ore
        cameBack: (key) => returned.has(key), // P-20: the block of the cell was dug and is back
        listening: () => listening,
        names: () => {
            const out = {};
            for (const name of broken.values())
                out[name] = (out[name] ?? 0) + 1;
            return out;
        },
        stop: () => {
            if (!listening)
                return;
            listening = false;
            try {
                bot.removeListener('blockUpdate', onUpdate);
            } catch (err) {
                // gone with the bot
            }
        },
    };
}

// X11: once the block in target.pos is broken, the path search of the collect plugin (its own Movements,
// the walk to the drops) gets cost 100 for every block of the asked types. Returns the function that takes
// the rule away again.
function keepOtherTargets(bot, blocktypes, target) {
    try {
        const list = bot.collectBlock?.movements?.exclusionAreasBreak;
        if (!Array.isArray(list))
            return () => {};
        const rule = (block) => (target.broken === true && block && blocktypes.includes(block.name) ? 100 : 0);
        list.push(rule);
        return () => {
            const at = list.indexOf(rule);
            if (at >= 0)
                list.splice(at, 1);
        };
    } catch (err) {
        return () => {};
    }
}

// v0.1.4.9 (C1): a setting as the agent runs with it. src/agent/settings.js holds the settings the mind
// server gave the agent (settings.js, the profile, SETTINGS_JSON, the tests); settings.js itself is read
// when that object lacks the key (a unit test, a script without the mind server).
function currentSetting(name) {
    try {
        if (agentSettings && Object.prototype.hasOwnProperty.call(agentSettings, name))
            return agentSettings[name];
    } catch (err) {
        // the value of the file
    }
    return settings[name];
}

// X11: what the inventory gained of the given item names.
function gainOf(before, after, names) {
    if (!before || !after)
        return 0;
    const gain = world.getInventoryGain(before, after);
    return [...new Set(names)].reduce((n, name) => n + (gain[name] ?? 0), 0);
}

// v0.1.4.16 (T4's W133 rerun): the watched breaks are a check of the own count, never a count of their own (before, the larger
// of the two counted: X11's mostBroken). A name the block updates show gone more often than the bot broke it is logged only.
function noteUncountedBreaks(own, watched) {
    try {
        for (const [name, n] of Object.entries(watched ?? {})) {
            const more = n - (own?.[name] ?? 0);
            if (more > 0)
                console.log(`Collect: the block updates show ${more} more ${name} gone near the bot than it broke itself; not counted.`);
        }
    } catch (err) {
        // only a note
    }
}

// v0.1.4.8 (B1, F4): the result of collectBlock names what the inventory gained, not what was broken
// (tall_grass broken by hand drops nothing). Without a readable inventory the count is what was
// broken, as in v0.1.4.7.
const GAIN_SETTLE_MS = 500; // a picked up item reaches the inventory a moment after the block broke
const NEEDS_SHEARS = new Set(['short_grass', 'grass', 'tall_grass', 'fern', 'large_fern', 'seagrass', 'tall_seagrass',
    'vine', 'glow_lichen', 'hanging_roots', 'nether_sprouts']);

// The counts of the inventory, the off-hand included, or null when the inventory cannot be read.
function inventoryCounts(bot) {
    try {
        return Array.isArray(bot.inventory?.slots) ? world.getInventoryCounts(bot) : null;
    } catch (err) {
        return null;
    }
}

function itemList(items) {
    return items.map(item => `${item.count} ${item.name}`).join(', ');
}

// The text of collectBlock. broken: {name: count} of the broken blocks; got: sumItemCounts of the gain; stood (v0.1.4.14,
// P-20): { name, pos } of a dug block that did not break, for `I broke 0 black_bed: the black_bed at (x, y, z) did not break.`
function collectedText(blockType, broken, got, hasShears, stood = null) {
    const brokenList = world.sumItemCounts(broken);
    const brokenCount = brokenList.reduce((n, b) => n + b.count, 0);
    if (got.length > 0) {
        const liquid = blockType === 'water' || blockType === 'lava'; // a bucket is filled, nothing breaks
        if (brokenCount === 0 || liquid || got.some(item => item.name === blockType))
            return `Collected ${itemList(got)}.`;
        return `I broke ${itemList(brokenList)} and got ${itemList(got)}.`;
    }
    if (brokenCount === 0) {
        if (stood)
            return brokeNoneText(blockType, stoodReason(stood.name, stood.pos));
        return `Collected 0 ${blockType}.`;
    }
    let text = `I broke ${itemList(brokenList)} and got nothing.`;
    const names = brokenList.map(b => b.name);
    if (!hasShears && names.every(name => NEEDS_SHEARS.has(name)))
        text += ` ${names.join(' and ')} ${names.length === 1 ? 'drops' : 'drop'} nothing without shears.`;
    return text;
}

async function collectResult(bot, blockType, broken, collected, before, stood = null) {
    if (!before)
        return { text: stood && collected <= 0 ? brokeNoneText(blockType, stoodReason(stood.name, stood.pos)) : `Collected ${collected} ${blockType}.`, got: collected > 0 };
    let after = inventoryCounts(bot) ?? before;
    let gained = world.getInventoryGain(before, after);
    const total = () => Object.values(gained).reduce((n, count) => n + count, 0);
    for (let waited = 0; total() < collected && waited < GAIN_SETTLE_MS && !bot.interrupt_code; waited += 100) {
        await new Promise(resolve => setTimeout(resolve, 100));
        after = inventoryCounts(bot) ?? before;
        gained = world.getInventoryGain(before, after);
    }
    const got = world.sumItemCounts(gained);
    return { text: collectedText(blockType, broken, got, (after.shears ?? 0) > 0, stood), got: got.length > 0 };
}

// v0.1.4.8 (B1): the refusal of the guard for a position, or null. Only the guard of v0.1.4.8 has
// refusal(); without it the wrapped bot.dig and bot.placeBlock refuse as in v0.1.4.7.
function guardRefusal(bot, pos, action, details) {
    const guard = bot.areaGuard;
    if (!guard || typeof guard.refusal !== 'function')
        return null;
    try {
        const refusal = details ? guard.refusal(pos, action, details) : guard.refusal(pos, action);
        return refusal && typeof refusal === 'object' ? refusal : null;
    } catch (err) {
        return null; // the wrapped bot.dig and bot.placeBlock still ask the guard
    }
}

function refusalText(refusal, fallback) {
    return typeof refusal?.text === 'string' && refusal.text.trim() !== '' ? refusal.text : fallback;
}

export async function pickupNearbyItems(bot) {
    /**
     * Pick up all nearby items.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the items were picked up, false otherwise.
     * @example
     * await skills.pickupNearbyItems(bot);
     **/
    const distance = 8;
    // v0.1.4.13 (Q5, Q6): an item the bot tossed in the last 30 s and a player's death drops (within 4 blocks of where he
    // died, for 5 minutes) are left; for a death the text is said once
    const leave = (entity) => {
        const why = leftAlone(bot, entity);
        if (why?.why === 'death' && takeLeaveText(why.death))
            log(bot, leaveThingsText(why.death.name, why.death.at));
        return why !== null;
    };
    const getNearestItem = bot => bot.nearestEntity(entity => entity.name === 'item' && bot.entity.position.distanceTo(entity.position) < distance && !leave(entity));
    let nearestItem = getNearestItem(bot);
    let pickedUp = 0;
    while (nearestItem) {
        let movements = new pf.Movements(bot);
        movements.canDig = false;
        bot.pathfinder.setMovements(movements);
        await goToGoal(bot, new pf.goals.GoalFollow(nearestItem, 1));
        await new Promise(resolve => setTimeout(resolve, 200));
        let prev = nearestItem;
        nearestItem = getNearestItem(bot);
        if (prev === nearestItem) {
            break;
        }
        pickedUp++;
    }
    log(bot, `Picked up ${pickedUp} items.`);
    return true;
}

// v0.1.4.8 (B4, P2): pickUpItems
const PICK_UP_LIMIT_MS = 60000; // for all items together
const PICK_UP_WAIT_MS = 2500;   // a thrown item cannot be picked up for 2 s
const PICK_UP_REACH = 2;        // the bot waits for an item this near
const PICK_UP_TRIES = 2;        // per item

export async function pickUpItems(bot, name='', range=16) {
    /**
     * Walk to the items that lie on the ground within range, nearest first, and pick them up. Waits for the pick-up delay of thrown items and stops after 60 seconds. Never digs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} name, the name of the item to pick up. Defaults to '', which picks up every item.
     * @param {number} range, the distance to look for items. Defaults to 16.
     * @returns {Promise<boolean>} true if the inventory gained something, false otherwise.
     * @example
     * await skills.pickUpItems(bot, "oak_fence", 16);
     **/
    const start = Date.now();
    const before = inventoryCounts(bot);
    const targets = world.getNearbyItems(bot, name, range);
    if (targets.length === 0) {
        log(bot, `I see no ${name || 'items'} on the ground within ${range} blocks.`);
        return false;
    }
    const tries = new Map();
    while (!bot.interrupt_code && Date.now() - start < PICK_UP_LIMIT_MS) {
        const next = nextItemToPickUp(bot, targets, tries);
        if (!next)
            break;
        tries.set(next.id, (tries.get(next.id) ?? 0) + 1);
        if (next.position.distanceTo(bot.entity.position) > 1) {
            try {
                const movements = new pf.Movements(bot);
                movements.canDig = false;
                await walkWith(bot, new pf.goals.GoalFollow(next, 1), movements, Math.max(1, PICK_UP_LIMIT_MS - (Date.now() - start)));
            } catch (err) {
                // no way to this item now: it is tried again later
            }
        }
        if (!isGone(bot, next) && next.position.distanceTo(bot.entity.position) <= PICK_UP_REACH)
            await waitUntilGone(bot, next, Math.min(PICK_UP_WAIT_MS, PICK_UP_LIMIT_MS - (Date.now() - start)));
    }
    // the inventory can change a moment after the item left the ground
    const gone = targets.filter(item => isGone(bot, item)).map(droppedStack).reduce((n, stack) => n + stack.count, 0);
    let after = inventoryCounts(bot);
    const gainedCount = () => Object.values(world.getInventoryGain(before, after)).reduce((n, count) => n + count, 0);
    for (let waited = 0; before && after && gainedCount() < gone && waited < GAIN_SETTLE_MS && !bot.interrupt_code; waited += 100) {
        await new Promise(resolve => setTimeout(resolve, 100));
        after = inventoryCounts(bot);
    }
    const got = before && after ? world.sumItemCounts(world.getInventoryGain(before, after)) : [];
    const rest = targets.filter(item => !isGone(bot, item)).map(droppedStack);
    log(bot, pickUpText(got, rest, Boolean(bot.interrupt_code)));
    return got.length > 0;
}

function isGone(bot, entity) {
    return entity.isValid === false || bot.entities[entity.id] !== entity;
}

// The nearest item of the list that is still there and was not tried too often.
function nextItemToPickUp(bot, items, tries) {
    const me = bot.entity.position;
    let best = null;
    for (const item of items) {
        if (isGone(bot, item) || (tries.get(item.id) ?? 0) >= PICK_UP_TRIES)
            continue;
        if (!best || item.position.distanceTo(me) < best.position.distanceTo(me))
            best = item;
    }
    return best;
}

async function waitUntilGone(bot, entity, ms) {
    const start = Date.now();
    while (!isGone(bot, entity) && !bot.interrupt_code && Date.now() - start < ms)
        await new Promise(resolve => setTimeout(resolve, 100));
}

function droppedStack(entity) {
    try {
        const item = typeof entity.getDroppedItem === 'function' ? entity.getDroppedItem() : null;
        if (item && item.name)
            return { name: item.name, count: item.count > 0 ? item.count : 1 };
    } catch (err) {
        // the name is not known yet
    }
    return { name: 'item', count: 1 };
}

function pickUpText(got, rest, stopped) {
    const parts = [];
    if (got.length > 0)
        parts.push(`I picked up ${itemList(got)}.`);
    if (rest.length > 0) {
        const left = world.sumItemCounts(rest);
        const count = left.reduce((n, item) => n + item.count, 0);
        const what = `${count} ${count === 1 ? 'item' : 'items'}: ${left.map(item => item.name).join(', ')}.`;
        parts.push(stopped ? `I was stopped before I picked up ${what}` : `I could not pick up ${what}`);
    }
    if (parts.length === 0)
        parts.push('I picked up nothing. The items are no longer there.');
    return parts.join(' ');
}


export async function breakBlockAt(bot, x, y, z) {
    /**
     * Break the block at the given position. Will use the bot's equipped item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate of the block to break.
     * @param {number} y, the y coordinate of the block to break.
     * @param {number} z, the z coordinate of the block to break.
     * @returns {Promise<boolean>} true if the block was broken, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.breakBlockAt(bot, position.x, position.y - 1, position.x);
     **/
    if (x == null || y == null || z == null) throw new Error('Invalid position to break block at.');
    let block = bot.blockAt(Vec3(x, y, z));
    if (block.name !== 'air' && block.name !== 'water' && block.name !== 'lava') {
        if (bot.modes.isOn('cheat')) {
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' air';
            bot.chat(msg);
            log(bot, `Used /setblock to break block at ${x}, ${y}, ${z}.`);
            return true;
        }

        // v0.1.4.8 (B1): a refusal of the guard names its reason in the output
        const refusal = guardRefusal(bot, block.position, 'break');
        if (refusal) {
            log(bot, refusalText(refusal, `I may not break the ${block.name} at ${block.position}.`));
            return false;
        }

        if (bot.entity.position.distanceTo(block.position) > 4.5) {
            let pos = block.position;
            let movements = new pf.Movements(bot);
            movements.canPlaceOn = false;
            movements.allow1by1towers = false;
            bot.pathfinder.setMovements(movements);
            await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
            if (bot.interrupt_code)
                return false; // v0.1.4.8 (B3): the walk was stopped
        }
        if (bot.game.gameMode !== 'creative') {
            await bot.tool.equipForBlock(block);
            const itemId = bot.heldItem ? bot.heldItem.type : null
            if (!block.canHarvest(itemId)) {
                log(bot, `Don't have right tools to break ${block.name}.`);
                return false;
            }
        }
        try {
            await bot.dig(block, true);
        } catch (err) {
            if (err?.name !== 'ProtectedAreaError')
                throw err;
            log(bot, err.message); // v0.1.4.8 (B1): the text of the guard instead of an exception
            return false;
        }
        log(bot, `Broke ${block.name} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    else {
        log(bot, `Skipping block at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)} because it is ${block.name}.`);
        return false;
    }
    return true;
}


export async function placeBlock(bot, blockType, x, y, z, placeOn='bottom', dontCheat=false) {
    /**
     * Place the given block type at the given position. It will build off from any adjacent blocks. Will fail if there is a block in the way or nothing to build off of.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to place, which can be a block or item name.
     * @param {number} x, the x coordinate of the block to place.
     * @param {number} y, the y coordinate of the block to place.
     * @param {number} z, the z coordinate of the block to place.
     * @param {string} placeOn, the preferred side of the block to place on. Can be 'top', 'bottom', 'north', 'south', 'east', 'west', or 'side'. Defaults to bottom. Will place on first available side if not possible.
     * @param {boolean} dontCheat, overrides cheat mode to place the block normally. Defaults to false.
     * @returns {Promise<boolean>} true if the block was placed, false otherwise.
     * @example
     * let p = world.getPosition(bot);
     * await skills.placeBlock(bot, "oak_log", p.x + 2, p.y, p.x);
     * await skills.placeBlock(bot, "torch", p.x + 1, p.y, p.x, 'side');
     **/
    const target_dest = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));

    if (blockType === 'air') {
        log(bot, `Placing air (removing block) at ${target_dest}.`);
        return await breakBlockAt(bot, x, y, z);
    }

    if (bot.modes.isOn('cheat') && !dontCheat) {
        if (bot.restrict_to_inventory) {
            let block = bot.inventory.findInventoryItem(blockType);
            if (!block) {
                log(bot, `Cannot place ${blockType}, you are restricted to your current inventory.`);
                return false;
            }
        }

        // invert the facing direction
        let face = placeOn === 'north' ? 'south' : placeOn === 'south' ? 'north' : placeOn === 'east' ? 'west' : 'east';
        if (blockType.includes('torch') && placeOn !== 'bottom') {
            // insert wall_ before torch
            blockType = blockType.replace('torch', 'wall_torch');
            if (placeOn !== 'side' && placeOn !== 'top') {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType.includes('button') || blockType === 'lever') {
            if (placeOn === 'top') {
                blockType += `[face=ceiling]`;
            }
            else if (placeOn === 'bottom') {
                blockType += `[face=floor]`;
            }
            else {
                blockType += `[facing=${face}]`;
            }
        }
        if (blockType === 'ladder' || blockType === 'repeater' || blockType === 'comparator') {
            blockType += `[facing=${face}]`;
        }
        if (blockType.includes('stairs')) {
            blockType += `[facing=${face}]`;
        }
        if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
        let msg = '/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z) + ' ' + blockType;
        bot.chat(msg);
        if (blockType.includes('door'))
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y+1) + ' ' + Math.floor(z) + ' ' + blockType + '[half=upper]');
        if (blockType.includes('bed'))
            if (useDelay) { await new Promise(resolve => setTimeout(resolve, blockPlaceDelay)); }
            bot.chat('/setblock ' + Math.floor(x) + ' ' + Math.floor(y) + ' ' + Math.floor(z-1) + ' ' + blockType + '[part=head]');
        log(bot, `Used /setblock to place ${blockType} at ${target_dest}.`);
        return true;
    }

    let item_name = blockType;
    if (item_name == "redstone_wire")
        item_name = "redstone";
    else if (item_name === 'water') {
        item_name = 'water_bucket';
    }
    else if (item_name === 'lava') {
        item_name = 'lava_bucket';
    }
    let block_item = bot.inventory.findInventoryItem(item_name);
    if (!block_item && bot.game.gameMode === 'creative' && !bot.restrict_to_inventory) {
        await bot.creative.setInventorySlot(36, mc.makeItem(item_name, 1)); // 36 is first hotbar slot
        block_item = bot.inventory.findInventoryItem(item_name);
    }
    if (!block_item) {
        log(bot, `Don't have any ${item_name} to place.`);
        return false;
    }

    // v0.1.4.8 (B1): a refusal of the guard names its reason in the output. The guard judges the item
    // that will be placed, not the item in the hand: seeds in a farm are allowed while the hand holds a hoe.
    const refusal = guardRefusal(bot, target_dest, 'place', { item: item_name });
    if (refusal) {
        log(bot, refusalText(refusal, `I may not place ${blockType} at ${target_dest}.`));
        return false;
    }

    const targetBlock = bot.blockAt(target_dest);
    if (targetBlock.name === blockType || (targetBlock.name === 'grass_block' && blockType === 'dirt')) {
        log(bot, `${blockType} already at ${targetBlock.position}.`);
        return false;
    }
    const empty_blocks = ['air', 'water', 'lava', 'grass', 'short_grass', 'tall_grass', 'snow', 'dead_bush', 'fern'];
    if (!empty_blocks.includes(targetBlock.name)) {
        log(bot, `${targetBlock.name} in the way at ${targetBlock.position}.`);
        const removed = await breakBlockAt(bot, x, y, z);
        if (!removed) {
            log(bot, `Cannot place ${blockType} at ${targetBlock.position}: block in the way.`);
            return false;
        }
        await new Promise(resolve => setTimeout(resolve, 200)); // wait for block to break
    }
    // get the buildoffblock and facevec based on whichever adjacent block is not empty
    let buildOffBlock = null;
    let faceVec = null;
    const dir_map = {
        'top': Vec3(0, 1, 0),
        'bottom': Vec3(0, -1, 0),
        'north': Vec3(0, 0, -1),
        'south': Vec3(0, 0, 1),
        'east': Vec3(1, 0, 0),
        'west': Vec3(-1, 0, 0),
    }
    let dirs = [];
    if (placeOn === 'side') {
        dirs.push(dir_map['north'], dir_map['south'], dir_map['east'], dir_map['west']);
    }
    else if (dir_map[placeOn] !== undefined) {
        dirs.push(dir_map[placeOn]);
    }
    else {
        dirs.push(dir_map['bottom']);
        log(bot, `Unknown placeOn value "${placeOn}". Defaulting to bottom.`);
    }
    dirs.push(...Object.values(dir_map).filter(d => !dirs.includes(d)));

    for (let d of dirs) {
        const block = bot.blockAt(target_dest.plus(d));
        if (!empty_blocks.includes(block.name)) {
            buildOffBlock = block;
            faceVec = new Vec3(-d.x, -d.y, -d.z); // invert
            break;
        }
    }
    if (!buildOffBlock) {
        log(bot, `Cannot place ${blockType} at ${targetBlock.position}: nothing to place on.`);
        return false;
    }

    const pos = bot.entity.position;
    const pos_above = pos.plus(Vec3(0,1,0));
    const dont_move_for = ['torch', 'redstone_torch', 'redstone', 'lever', 'button', 'rail', 'detector_rail', 
        'powered_rail', 'activator_rail', 'tripwire_hook', 'tripwire', 'water_bucket', 'string'];
    if (!dont_move_for.includes(item_name) && (pos.distanceTo(targetBlock.position) < 1.1 || pos_above.distanceTo(targetBlock.position) < 1.1)) {
        // too close
        let goal = new pf.goals.GoalNear(targetBlock.position.x, targetBlock.position.y, targetBlock.position.z, 2);
        let inverted_goal = new pf.goals.GoalInvert(goal);
        bot.pathfinder.setMovements(new pf.Movements(bot));
        await bot.pathfinder.goto(inverted_goal);
    }
    if (bot.entity.position.distanceTo(targetBlock.position) > 4.5) {
        // too far
        let pos = targetBlock.position;
        let movements = new pf.Movements(bot);
        bot.pathfinder.setMovements(movements);
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
        if (bot.interrupt_code)
            return false; // v0.1.4.8 (B3): the walk was stopped
    }

    // will throw error if an entity is in the way, and sometimes even if the block was placed
    try {
        if (item_name.includes('bucket')) {
            await useToolOnBlock(bot, item_name, buildOffBlock);
        }
        else {
            await bot.equip(block_item, 'hand');
            await bot.lookAt(buildOffBlock.position.offset(0.5, 0.5, 0.5));
            await bot.placeBlock(buildOffBlock, faceVec);
            log(bot, `Placed ${blockType} at ${target_dest}.`);
            await new Promise(resolve => setTimeout(resolve, 200));
            return true;
        }
    } catch (err) {
        if (err?.name === 'ProtectedAreaError')
            log(bot, err.message); // v0.1.4.8 (B1): the reason of the guard reaches the output
        log(bot, `Failed to place ${blockType} at ${target_dest}.`);
        return false;
    }
}

export async function equip(bot, itemName) {
    /**
     * Equip the given item to the proper body part, like tools or armor.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to equip.
     * @returns {Promise<boolean>} true if the item was equipped, false otherwise.
     * @example
     * await skills.equip(bot, "iron_pickaxe");
     **/
    if (itemName === 'hand') {
        await bot.unequip('hand');
        log(bot, `Unequipped hand.`);
        return true;
    }
    let item = bot.inventory.slots.find(slot => slot && slot.name === itemName);
    if (!item) {
        if (bot.game.gameMode === "creative") {
            await bot.creative.setInventorySlot(36, mc.makeItem(itemName, 1));
            item = bot.inventory.findInventoryItem(itemName);
        }
        else {
            log(bot, `You do not have any ${itemName} to equip.`);
            return false;
        }
    }
    if (itemName.includes('leggings')) {
        await bot.equip(item, 'legs');
    }
    else if (itemName.includes('boots')) {
        await bot.equip(item, 'feet');
    }
    else if (itemName.includes('helmet')) {
        await bot.equip(item, 'head');
    }
    else if (itemName.includes('chestplate') || itemName.includes('elytra')) {
        await bot.equip(item, 'torso');
    }
    else if (itemName.includes('shield')) {
        await bot.equip(item, 'off-hand');
    }
    else {
        await bot.equip(item, 'hand');
    }
    log(bot, `Equipped ${itemName}.`);
    return true;
}

export async function discard(bot, itemName, num=-1, walkAway=0) {
    /**
     * Discard the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to discard.
     * @param {number} num, the number of items to discard. Defaults to -1, which discards all items.
     * @param {number} walkAway, blocks to walk away before the items are tossed, for at most 3 seconds. Defaults to 0, which tosses where the bot stands.
     * @returns {Promise<boolean>} true if the item was discarded, false otherwise.
     * @example
     * await skills.discard(bot, "oak_log");
     **/
    // v0.1.4.8 (B6, S14): the walk away has a limit of 3 s; when it fails the items are tossed where the bot stands
    if (walkAway > 0 && world.getInventoryItem(bot, itemName))
        await walkAwayWithin(bot, walkAway, DISCARD_WALK_MS);
    const discarded = await tossItems(bot, itemName, num);
    if (discarded === 0) {
        log(bot, `You do not have any ${itemName} to discard.`);
        return false;
    }
    log(bot, `Discarded ${discarded} ${itemName}.`);
    return true;
}

// v0.1.4.11 (W5, the lead's fix round F3): the toss without a text, shared by discard (which says "Discarded")
// and giveToPlayer (which says what the player took). Returns the number of items tossed.
async function tossItems(bot, itemName, num = -1) {
    let discarded = 0;
    let fromOffhand = false;
    while (true) {
        let item = bot.inventory.findInventoryItem(itemName);
        if (!item) {
            // v0.1.4.8 (B2, E1): toss() sees slots 9 to 44 only, a stack of the off-hand goes to the hand first
            const offhand = world.getOffhandItem(bot);
            if (fromOffhand || !offhand || offhand.name !== itemName)
                break;
            fromOffhand = true;
            await bot.equip(offhand, 'hand');
            continue;
        }
        let to_discard = num === -1 ? item.count : Math.min(num - discarded, item.count);
        await bot.toss(item.type, null, to_discard);
        discarded += to_discard;
        if (num !== -1 && discarded >= num) {
            break;
        }
    }
    return discarded;
}

// v0.1.4.17 (N-2, a correction, no switch): the chest commands end with a stop and with the death of the bot. On
// 2026-11-16 the bot died on its walk to the chest, !putInChest went on to open the chest from the respawn point, and
// the 20 s wait for a window that could not open held the stop until the process was killed.
const CHEST_REACH = 6;        // blocks from the bot to the chest; farther off no window opens
const CHEST_POLL_MS = 50;
const CHEST_STOP_GRACE_MS = 1500; // a transfer that runs when the stop comes may end within this time

// Waits for promise, but at most graceMs after a stop: { done: true, value }, or { done: false } when it was left
// behind. Throws what the promise throws while it is waited for.
async function untilChestStopped(bot, promise, graceMs = 0) {
    let settled = null;
    promise.then((value) => { settled = { done: true, value }; }, (error) => { settled = { error }; });
    let stoppedAt = null;
    while (true) {
        await Promise.resolve();
        if (settled?.error)
            throw settled.error;
        if (settled)
            return settled;
        if (bot.interrupt_code) {
            stoppedAt ??= Date.now();
            if (Date.now() - stoppedAt >= graceMs)
                return { done: false };
        }
        await new Promise((resolve) => setTimeout(resolve, CHEST_POLL_MS));
    }
}

function closeWindowQuietly(window) {
    try {
        Promise.resolve(window?.close?.()).catch(() => {});
    } catch (err) {
        // the window is gone already
    }
}

// Walks to the chest and opens it. The window, or null with the reason in the output.
async function openChestAt(bot, chest) {
    const p = chest.position;
    const at = `(${p.x}, ${p.y}, ${p.z})`;
    if (!bot.interrupt_code)
        await goToPosition(bot, p.x, p.y, p.z, 2);
    if (bot.interrupt_code) {
        log(bot, `I stopped before I opened the chest at ${at}.`);
        return null;
    }
    if (bot.entity.position.distanceTo(p) > CHEST_REACH) {
        log(bot, `I could not get to the chest at ${at}.`);
        return null;
    }
    const opening = Promise.resolve(bot.openContainer(chest));
    const opened = await untilChestStopped(bot, opening);
    if (opened.done)
        return opened.value;
    opening.then(closeWindowQuietly, () => {}); // a window that opens after the stop is closed
    log(bot, `I stopped before I opened the chest at ${at}.`);
    return null;
}

export async function putInChest(bot, itemName, num=-1) {
    /**
     * Put the given item in the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to put in the chest.
     * @param {number} num, the number of items to put in the chest. Defaults to -1, which puts all items.
     * @returns {Promise<boolean>} true if the item was put in the chest, false otherwise.
     * @example
     * await skills.putInChest(bot, "oak_log");
     **/
    let chest = world.getNearestBlock(bot, 'chest', 32);
    if (!chest) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    let item = bot.inventory.findInventoryItem(itemName);
    if (!item) {
        log(bot, `You do not have any ${itemName} to put in the chest.`);
        return false;
    }
    let to_put = num === -1 ? item.count : Math.min(num, item.count);
    const chestContainer = await openChestAt(bot, chest);
    if (!chestContainer)
        return false;
    const put = await untilChestStopped(bot, chestContainer.deposit(item.type, null, to_put), CHEST_STOP_GRACE_MS);
    if (!put.done) {
        closeWindowQuietly(chestContainer);
        log(bot, `I stopped while I put ${itemName} in the chest; I do not know how many are in it.`);
        return false;
    }
    await chestContainer.close();
    log(bot, `Successfully put ${to_put} ${itemName} in the chest.`);
    return true;
}

export async function takeFromChest(bot, itemName, num=-1) {
    /**
     * Take the given item from the nearest chest, potentially from multiple slots.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item or block name to take from the chest.
     * @param {number} num, the number of items to take from the chest. Defaults to -1, which takes all items.
     * @returns {Promise<boolean>} true if the item was taken from the chest, false otherwise.
     * @example
     * await skills.takeFromChest(bot, "oak_log");
     * **/
    let chest = world.getNearestBlock(bot, 'chest', 32);
    if (!chest) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    const chestContainer = await openChestAt(bot, chest);
    if (!chestContainer)
        return false;
    
    // Find all matching items in the chest
    let matchingItems = chestContainer.containerItems().filter(item => item.name === itemName);
    if (matchingItems.length === 0) {
        log(bot, `Could not find any ${itemName} in the chest.`);
        await chestContainer.close();
        return false;
    }
    
    let totalAvailable = matchingItems.reduce((sum, item) => sum + item.count, 0);
    let remaining = num === -1 ? totalAvailable : Math.min(num, totalAvailable);
    let totalTaken = 0;
    
    // Take items from each slot until we've taken enough or run out
    for (const item of matchingItems) {
        if (remaining <= 0 || bot.interrupt_code) break;
        
        let toTakeFromSlot = Math.min(remaining, item.count);
        const took = await untilChestStopped(bot, chestContainer.withdraw(item.type, null, toTakeFromSlot), CHEST_STOP_GRACE_MS);
        if (!took.done) {
            closeWindowQuietly(chestContainer);
            log(bot, `I stopped while I took ${itemName} from the chest; I took at least ${totalTaken}.`);
            return totalTaken > 0;
        }
        
        totalTaken += toTakeFromSlot;
        remaining -= toTakeFromSlot;
    }
    
    await chestContainer.close();
    log(bot, `Successfully took ${totalTaken} ${itemName} from the chest.`);
    return totalTaken > 0;
}

export async function viewChest(bot) {
    /**
     * View the contents of the nearest chest.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the chest was viewed, false otherwise.
     * @example
     * await skills.viewChest(bot);
     * **/
    let chest = world.getNearestBlock(bot, 'chest', 32);
    if (!chest) {
        log(bot, `Could not find a chest nearby.`);
        return false;
    }
    const chestContainer = await openChestAt(bot, chest);
    if (!chestContainer)
        return false;
    let items = chestContainer.containerItems();
    log(bot, chestText(chest.position, items));
    await chestContainer.close();
    return true;
}

// v0.1.4.8 (B5, C3): one line, the same items added up, the largest count first. The output of an
// action is cut in the middle when it is long; a list of one line per stack lost its middle part.
function chestText(pos, items) {
    const at = `(${pos.x}, ${pos.y}, ${pos.z})`;
    const content = world.sumItemCounts(items);
    if (content.length === 0)
        return `The chest at ${at} is empty.`;
    return `The chest at ${at} contains: ${content.map(item => `${item.name} ${item.count}`).join(', ')}.`;
}

export async function consume(bot, itemName="") {
    /**
     * Eat/drink the given item.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemName, the item to eat/drink.
     * @returns {Promise<boolean>} true if the item was eaten, false otherwise.
     * @example
     * await skills.eat(bot, "apple");
     **/
    let item, name;
    if (itemName) {
        item = world.getInventoryItem(bot, itemName); // v0.1.4.8 (B2, E1): the off-hand too; equip below moves it to the hand
        name = itemName;
    }
    if (!item) {
        log(bot, `You do not have any ${name} to eat.`);
        return false;
    }
    // v0.1.4.8, fix round (X10): the lock for eating of the home pack; the hunger reflex and auto-eat do
    // not eat while it is held
    const lease = await acquireEatLock(bot, 'command');
    try {
        await bot.equip(item, 'hand');
        await bot.consume();
    } catch (err) {
        // X12: mineflayer refuses to eat with a full food level ("Food is full"): an answer, no exception
        if (/food is full/i.test(`${err?.message ?? err}`))
            log(bot, notHungryText(bot));
        else
            log(bot, `I could not eat the ${item.name}: ${err?.message ?? err}`);
        return false;
    } finally {
        lease.release();
    }
    log(bot, `Consumed ${item.name}.`);
    return true;
}

function notHungryText(bot) {
    return `I am not hungry. Food ${Math.round(bot.food ?? 20)} of 20.`;
}


export async function giveToPlayer(bot, itemType, username, num=1) {
    /**
     * Give the specified item to the specified player: as many as asked and as the bot has, a stack at a time.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} itemType, the name of the item to give.
     * @param {string} username, the username of the player to give the item to.
     * @param {number} num, the number of items to give. Defaults to 1; -1 gives all the bot has.
     * @returns {Promise<boolean>} true if the player took some of the items, false otherwise.
     * @example
     * await skills.giveToPlayer(bot, "oak_log", "player1");
     **/
    if (bot.username === username) {
        log(bot, `You cannot give items to yourself.`);
        return false;
    }
    // v0.1.4.14 (the owner's play of 2026-11-07, no switch): no kit refusal any more. The bot gives what is asked, as many
    // as it has, a stack at a time (each stack thrown from 2 blocks, the step back and the 30 s hold of v0.1.4.13), and
    // says the count; more than 3 kinds within a minute with a chest within 16 blocks add KIT_HINT after the give
    let player = bot.players[username]?.entity
    if (!player) {
        log(bot, giveFailedText(itemType, `I cannot find ${username}`));
        return false;
    }
    const have = countCarried(bot, itemType);
    if (have <= 0) {
        log(bot, giveFailedText(itemType, `I have no ${itemType}`));
        return false;
    }
    const now = Date.now();
    const given = (givenKinds.get(bot) ?? []).filter(g => now - g.at < 60000);
    const kinds = kindsGiven(given, itemType, now);
    givenKinds.set(bot, [...given, { item: itemType, at: now }]);
    const want = num === -1 || !Number.isFinite(num) ? have : Math.min(Math.max(1, Math.floor(num)), have);
    const stack = bot.registry?.itemsByName?.[itemType]?.stackSize ?? 64;

    // v0.1.4.11, W5: the items the player picked up are counted; the text says how many he took and where the rest lie
    let taken = 0;
    let dropped = 0;
    const onCollect = (collector, collected) => {
        if (collector?.username !== username)
            return;
        const item = droppedItemOf(collected);
        if (item && item.name !== itemType)
            return;
        taken += Number.isFinite(item?.count) && item.count > 0 ? item.count : Math.max(1, dropped - taken);
    };
    bot.on('playerCollect', onCollect);
    const water = { wet: false }; // P-25: set by tossStackTo when the line to the player is wet on every side
    try {
        // one toss: the stack, the step back, the wait for the pickup; the count thrown
        const tossOnce = async (count, from) => {
            const thrown = await tossStackTo(bot, player, username, itemType, count, from, water);
            if (thrown <= 0)
                return 0;
            dropped += thrown;
            const start = Date.now();
            // Q5: 3 blocks back, so that the server does not give the items back to the bot when they may be picked up
            await stepBackFrom(bot, player, GIVE_RULES.stepBack);
            while (taken < dropped && !bot.interrupt_code && Date.now() - start <= GIVE_RULES.waitMs) {
                await new Promise(resolve => setTimeout(resolve, 500));
            }
            return thrown;
        };
        while (dropped < want && !bot.interrupt_code) {
            player = bot.players[username]?.entity ?? player;
            const takenBefore = taken;
            const thrown = await tossOnce(Math.min(stack, want - dropped), GIVE_RULES.tossFrom);
            if (thrown <= 0)
                break;
            // v0.1.4.14 (W122, the stack beyond the player on a slope): the player picked up none of it: the bot picks
            // its stack up again and tosses it once more from 1 block; a second miss gives the honest text below
            if (taken === takenBefore && !bot.interrupt_code) {
                const back = await pickUpOwnDrop(bot, itemType);
                if (back > 0) {
                    dropped = Math.max(0, dropped - back);
                    player = bot.players[username]?.entity ?? player;
                    await tossOnce(back, GIVE_RULES.retryFrom);
                }
            }
        }
    } finally {
        bot.removeListener('playerCollect', onCollect);
    }
    if (dropped <= 0) {
        if (water.wet && !bot.interrupt_code)
            log(bot, wetGiveText(want, itemType)); // P-25, word for word
        else
            log(bot, giveFailedText(itemType, bot.interrupt_code ? 'I was stopped' : 'nothing could be thrown'));
        return false;
    }
    const hint = wantsKitHint(kinds, containerNear(bot, KIT_HINT_RANGE)) ? ` ${KIT_HINT}` : '';
    if (taken >= dropped) {
        log(bot, GIVE_TEXTS.given(dropped, itemType, username) + hint);
        return true;
    }
    const at = groundItemAt(bot, itemType) ?? bot.entity.position;
    if (taken <= 0) {
        // v0.1.4.14: a failed give says so plainly, so that the model never reads it as a success
        log(bot, givenNoneText(username, dropped, itemType, at) + hint);
        return false;
    }
    log(bot, GIVE_TEXTS.partly(username, taken, dropped, itemType, at) + hint);
    return true;
}

// v0.1.4.14: what the bot carries of an item: the stacks of the inventory and of the off-hand.
function countCarried(bot, itemType) {
    let n = 0;
    let slots = 0;
    try {
        slots = world.getInventoryCounts(bot)[itemType] ?? 0; // the slots of mineflayer, the off-hand included
    } catch (err) {
        slots = 0;
    }
    try {
        for (const item of bot.inventory.items())
            if (item?.name === itemType && Number.isFinite(item.count))
                n += item.count;
        const off = world.getOffhandItem(bot);
        if (off?.name === itemType && Number.isFinite(off.count))
            n += off.count;
    } catch (err) {
        // what was counted stands
    }
    return Math.max(n, slots);
}

// v0.1.4.14: one stack of a give (Q5 of v0.1.4.13 for each stack): from `from` blocks (1.5, as close as the collision
// allows; 1 for the second toss), on the player's level, one step back when nearer than 1 block, the look at the player's
// feet (a short arc: on a slope a stack thrown at the eyes from 2 blocks landed beyond his reach), the toss; the items of
// this toss are left alone by the item reflex for 30 s. The count thrown.
async function tossStackTo(bot, player, username, itemType, count, from = GIVE_RULES.tossFrom, state = null) {
    await goToPlayer(bot, username, from);
    if (bot.interrupt_code)
        return 0;
    // if we are 2 below the player
    if (bot.entity.position.y < player.position.y - 1) {
        await goToPlayer(bot, username, 1);
    }
    // too close: one step back
    if (bot.entity.position.distanceTo(player.position) < GIVE_RULES.tooClose && !bot.interrupt_code) {
        await moveAwayFromEntity(bot, player, from);
    }
    // v0.1.4.14 (P-25, the play of 2026-11-09): water or lava on the line to the player at ground level, or within 2 blocks
    // behind him (the stack flew into the water): the bot walks to a side of him where the line is dry (up to 3 sides,
    // drySides) and tosses from 1 block there; none: state.wet, and the caller says wetGiveText
    const read = (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null;
    if (wetLine(read, bot.entity.position, player.position)) {
        let dry = false;
        for (const side of drySides(read, player.position, bot.entity.position)) {
            if (bot.interrupt_code)
                return 0;
            try {
                await walkWith(bot, new pf.goals.GoalBlock(side.x, side.y, side.z), noDigMovements(bot), GIVE_RULES.pickupWalkMs);
            } catch (err) {
                // measured below
            }
            if (!wetLine(read, bot.entity.position, player.position)) {
                dry = true;
                break;
            }
        }
        if (!dry) {
            if (state)
                state.wet = true;
            return 0;
        }
    }
    const feet = player.position;
    await bot.lookAt(typeof feet?.offset === 'function' ? feet.offset(0, 0.1, 0) : feet, true); // the feet, not the eyes
    // W122: the look reaches the server before the toss (a stack thrown in the same tick flew the way the bot had faced
    // on its walk, 6 blocks behind it)
    if (typeof bot.waitForTicks === 'function')
        await bot.waitForTicks(2);
    const before = countCarried(bot, itemType);
    const tossing = startTossing(bot);
    try {
        // F3: the toss says nothing itself; the texts of W5 say what the player took
        const thrown = await tossItems(bot, itemType, count);
        if (thrown <= 0)
            return 0;
        return Math.max(0, before - countCarried(bot, itemType)) || thrown;
    } finally {
        tossing();
    }
}

// v0.1.4.14 (W122): the bot's own stack that the player did not pick up: the bot walks onto the nearest dropped item of
// the kind within 8 blocks (no digging, at most 6 s) and waits up to 2.5 s until the server hands it over (a thrown item
// waits 2 s before anyone may take it). The count it got back. Never throws.
async function pickUpOwnDrop(bot, itemType) {
    return pickUpDrop(bot, itemType);
}

// v0.1.4.14 (W122): a dropped item of the kind within 8 blocks, picked up from a stand of pickupStands (home/
// pickup_logic.js: a cell from which the server's pickup range touches the item): the bot walks into the stand (no
// digging, at most 6 s), breaks the leaf at head height of a stand that has one when no protected area is within 8
// blocks and the guard allows it, and waits up to 2.5 s for the server to hand the item over; at most 3 stands. Without
// a stand, the walk onto the item as before. The count it got. Never throws.
async function pickUpDrop(bot, itemType) {
    const before = countCarried(bot, itemType);
    return await pickUpAt(bot, () => groundItemAt(bot, itemType), () => Math.max(0, countCarried(bot, itemType) - before), itemType);
}

// v0.1.4.14 (W122, P-26): the walk into a stand of pickupStands for a dropped item. `locate()` gives the item's position
// now (null once it is gone), `gained()` what the bot got of it (more than 0 ends the wait), `label` names it in the
// console lines. Never throws.
async function pickUpAt(bot, locate, gained, label = 'item') {
    try {
        const at = locate();
        if (!at || at.distanceTo(bot.entity.position) > 8 || bot.interrupt_code)
            return 0;
        const waitGain = async () => {
            const start = Date.now();
            while (gained() === 0 && !bot.interrupt_code && Date.now() - start <= GIVE_RULES.pickupWaitMs)
                await new Promise(resolve => setTimeout(resolve, 250));
            return gained();
        };
        const nameAt = (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null;
        const stands = pickupStands(nameAt, at, bot.entity.position)
            .filter(s => !s.dig || (!protectedAreaNear(bot, s.dig, 8) && !guardRefusal(bot, new Vec3(s.dig.x, s.dig.y, s.dig.z), 'break')));
        const cell = (p) => `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
        console.log(`Skills: picking up ${label} at ${cell(at)} from ${stands.length} stands (${stands.slice(0, 3).map(cell).join(', ')}); the bot at ${cell(bot.entity.position)}`);
        for (const stand of stands.slice(0, 3)) {
            if (bot.interrupt_code)
                break;
            await walkWith(bot, new pf.goals.GoalBlock(stand.x, stand.y, stand.z), noDigMovements(bot), GIVE_RULES.pickupWalkMs);
            const now = locate();
            console.log(`Skills: at ${cell(bot.entity.position)} for the stand ${cell(stand)}, the item ${now ? `at ${cell(now)}` : 'gone'}`);
            if (stand.dig) {
                const leaf = bot.blockAt(new Vec3(stand.dig.x, stand.dig.y, stand.dig.z));
                if (leaf && /_leaves$/.test(leaf.name))
                    await bot.dig(leaf);
            }
            if (await waitGain() > 0)
                return gained();
        }
        // no stand, or none of them got it: the walk onto the item, as before
        const left = locate();
        if (left && !bot.interrupt_code) {
            await walkWith(bot, new pf.goals.GoalNear(Math.floor(left.x), Math.floor(left.y), Math.floor(left.z), 1), noDigMovements(bot), GIVE_RULES.pickupWalkMs);
            return await waitGain();
        }
        return gained();
    } catch (err) {
        return 0;
    }
}

// v0.1.4.14: true when a saved area of the guard lies within `range` blocks of `pos` (sampled every 4 blocks of the
// cube, and the cell itself). Never throws.
function protectedAreaNear(bot, pos, range) {
    try {
        const areaAt = bot.areaGuard?.areaAt;
        if (typeof areaAt !== 'function')
            return false;
        for (let dx = -range; dx <= range; dx += 4)
            for (let dy = -range; dy <= range; dy += 4)
                for (let dz = -range; dz <= range; dz += 4)
                    if (areaAt({ x: pos.x + dx, y: pos.y + dy, z: pos.z + dz }))
                        return true;
        return false;
    } catch (err) {
        return true; // unknown: no leaf is broken
    }
}

// v0.1.4.14: true when a chest (or a barrel) stands within `range` blocks of the bot. Never throws.
function containerNear(bot, range) {
    try {
        return world.getNearestBlocksWhere(bot, block => isContainerName(block?.name), range, 1).length > 0;
    } catch (err) {
        return false;
    }
}

// v0.1.4.13 (Q5): the distances of the give: after the toss 3 blocks back (the server gives a thrown item to whoever
// stands on it once 2 s have passed); the step back takes at most 2 s; the wait for the pickup 3 s. v0.1.4.14 (W122):
// the toss from 1.5 blocks (as close as the collision allows), a bot nearer than 1 block steps back first; a stack
// nobody took is picked up again (a walk of at most 6 s, a wait of 2.5 s) and tossed once more from 1 block. The kinds
// given in the last minute, per bot, for the kit hint.
const GIVE_RULES = Object.freeze({ tossFrom: 1.5, tooClose: 1, retryFrom: 1, stepBack: 3, stepBackMs: 2000, waitMs: 3000,
    pickupWalkMs: 6000, pickupWaitMs: 2500 });
const givenKinds = new WeakMap();

// Q5: walks `blocks` further away from the player (the cell that far behind the bot on the line from the player), at
// most 2 s, without digging. Never throws.
async function stepBackFrom(bot, player, blocks) {
    try {
        const me = bot.entity.position;
        const from = player?.position;
        if (!from || bot.interrupt_code)
            return;
        let dx = me.x - from.x;
        let dz = me.z - from.z;
        const len = Math.hypot(dx, dz);
        if (len < 0.01) {
            dx = 1;
            dz = 0;
        } else {
            dx /= len;
            dz /= len;
        }
        const goal = new pf.goals.GoalNear(Math.floor(me.x + dx * blocks), Math.floor(me.y), Math.floor(me.z + dz * blocks), 1);
        await walkWith(bot, goal, noDigMovements(bot), GIVE_RULES.stepBackMs);
    } catch (err) {
        // the bot stays where it stands
    }
}

// The item of a dropped item entity ({ name, count }), or null when it cannot be read.
function droppedItemOf(entity) {
    try {
        const item = typeof entity?.getDroppedItem === 'function' ? entity.getDroppedItem() : null;
        return item && typeof item.name === 'string' ? item : null;
    } catch (err) {
        return null;
    }
}

// The position of the dropped item of this name nearest to the bot, or null.
function groundItemAt(bot, itemType) {
    try {
        const me = bot.entity.position;
        let best = null;
        for (const entity of Object.values(bot.entities ?? {})) {
            if (entity?.name !== 'item' || !entity.position || droppedItemOf(entity)?.name !== itemType)
                continue;
            if (!best || entity.position.distanceTo(me) < best.position.distanceTo(me))
                best = entity;
        }
        return best ? best.position : null;
    } catch (err) {
        return null;
    }
}

export async function goToGoal(bot, goal) {
    /**
     * Navigate to the given goal. Use doors and attempt minimally destructive movements.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {pf.goals.Goal} goal, the goal to navigate to.
     * @returns {Promise<boolean>} true when the walk ended, false when it was interrupted.
     **/
    if (bot.interrupt_code)
        return false; // v0.1.4.8 (B3): a stopped action starts no walk

    const nonDestructiveMovements = keepOutRule(bot, runRule(bot, new pf.Movements(bot)));
    const dontBreakBlocks = ['glass', 'glass_pane'];
    for (let block of dontBreakBlocks) {
        nonDestructiveMovements.blocksCantBreak.add(mc.getBlockId(block));
    }
    nonDestructiveMovements.placeCost = 2;
    nonDestructiveMovements.digCost = 10;

    const destructiveMovements = keepOutRule(bot, runRule(bot, new pf.Movements(bot)));

    let final_movements = destructiveMovements;

    const pathfind_timeout = 1000;
    if (await bot.pathfinder.getPathTo(nonDestructiveMovements, goal, pathfind_timeout).status === 'success') {
        final_movements = nonDestructiveMovements;
        log(bot, `Found non-destructive path.`);
    }
    else if (await bot.pathfinder.getPathTo(destructiveMovements, goal, pathfind_timeout).status === 'success') {
        log(bot, `Found destructive path.`);
    }
    else {
        // v0.1.4.14 (P-19, the play of 2026-11-09, SPEC 8.3.1): the fallback that digs its way runs only for a way of at most
        // 32 blocks (on legs of 120 blocks it dug into a cave and under water); a longer way is walked as near as the path
        // finder gets without digging, then noWayText. The fallback never digs below the start level minus 1 and never a
        // block touching water or lava (restrictFallbackDigging).
        const way = fallbackAllowed(bot.entity.position, goal);
        if (!way.allowed)
            return await walkNearWithoutDigging(bot, goal, way.point);
        log(bot, `Path not found, but attempting to navigate anyway using destructive movements.`);
        restrictFallbackDigging(bot, destructiveMovements, bot.entity.position.y, bot.entity.position);
    }

    if (bot.interrupt_code)
        return false;

    return (await walkWith(bot, goal, final_movements)) === 'arrived';
}

// v0.1.4.14 (P-29): the sprint rule of every walk of the skills: no sprint below 7 food points (the game refuses it and the
// physics would run ahead of the server), and none while a long walk holds the run (holdRun). Returns the movements.
function runRule(bot, movements) {
    try {
        movements.allowSprinting = maySprint(bot.food) && !runHeld.has(bot);
    } catch (err) {
        // the movements keep their default
    }
    return movements;
}
const runHeld = new WeakSet(); // the bots whose current walk is a long way with little food

function holdRun(bot) {
    runHeld.add(bot);
}

function releaseRun(bot) {
    runHeld.delete(bot);
}

// P-19: the dig rule of the fallback as a break exclusion of the path search (Movements.exclusionAreasBreak, which
// safeToBreak reads): never (cost 100) a block below the start level minus 1 or one touching water or lava. The path
// finder's dontCreateFlow keeps the top and the four sides dry already; the block below is ours. Never throws.
// v0.1.4.16 (F7): with the start cell, the leaves of a canopy around it are allowed (mayDigOnFallback's canopy rule).
function restrictFallbackDigging(bot, movements, startY, start = null) {
    try {
        if (!Array.isArray(movements.exclusionAreasBreak))
            movements.exclusionAreasBreak = [];
        const read = blockNameReader(bot);
        const from = start ? { x: Math.floor(start.x), y: Math.floor(start.y + 0.01), z: Math.floor(start.z) } : null;
        movements.exclusionAreasBreak.push(block => (block?.position && !mayDigOnFallback(read, block.position, startY, from) ? 100 : 0));
    } catch (err) {
        // the path search keeps its own rules
    }
}

// The name of the block at a cell, null for one that is not loaded.
function blockNameReader(bot) {
    return (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.name ?? null;
}

// v0.1.4.16 (F10): the keep-out rule of every walk of the skills (applyKeepOut of the home pack): the no_enter areas of the
// saved areas (bot.areaGuard.listAreas, the store's areas of the dimension of the bot, when the guard gives them: a cave
// mouth the survey saved, an area a rule keeps the bot out of) cost 100 a cell, so a walk crosses one only when there is no
// other way. An area the bot stands in is free, so it can walk out. Returns the movements. Never throws.
function keepOutRule(bot, movements) {
    try {
        const list = bot?.areaGuard?.listAreas?.();
        if (Array.isArray(list) && list.length > 0)
            applyKeepOut(movements, list, { from: bot.entity?.position ?? null, dimension: bot.game?.dimension ?? null });
    } catch (err) {
        // the path search keeps its own rules
    }
    return movements;
}

// v0.1.4.16 (F7, the play of 2026-11-10: "no way without digging" inside a leaf canopy): true when the bot's feet have
// leaves in two or more of their six neighbours (inCanopy of way_logic.js).
function inCanopyHere(bot) {
    try {
        return inCanopy(blockNameReader(bot), bot.entity.position);
    } catch (err) {
        return false;
    }
}

// F7: the movements of the long way out of a canopy: they may dig leaves and nothing else (the model is movementsFor of
// the wood pack: blocksCantBreak holds every block but the leaves). The text of the walk is unchanged.
function leavesOnlyMovements(bot) {
    const movements = new pf.Movements(bot);
    movements.canDig = true;
    movements.blocksCantBreak = new Set((bot.registry?.blocksArray ?? []).filter(b => !isLeavesName(b.name)).map(b => b.id));
    return runRule(bot, movements);
}

// P-19: the long way (more than 32 blocks) with no path found in a second: the bot walks as near as the path finder gets
// without digging, round by round (a search of up to 10 s, the partial path to its best node, walked while each round
// brings it 1 block or more nearer; a search that finds a way after all walks it), then says noWayText. The text is
// noted (noWaySaid) so that goToPosition does not say where it stopped a second time. true only when it arrived.
const NO_WAY_ROUNDS = 10;
const noWaySaid = new WeakMap(); // bot -> when noWayText was said last

async function walkNearWithoutDigging(bot, goal, point) {
    const aim = new Vec3(point.x + 0.5, point.y, point.z + 0.5);
    const far = () => bot.entity.position.distanceTo(aim);
    const budget = { leftMs: PLAYER_SEARCH.totalMs }; // at most 20 s of search in all, as the walk to the player (F15)
    // v0.1.4.16 (F7): inside a canopy the walk may dig leaves only; elsewhere nothing, as before
    const movementsOf = inCanopyHere(bot) ? leavesOnlyMovements : noDigMovements;
    for (let round = 0; round < NO_WAY_ROUNDS && !bot.interrupt_code; round++) {
        const r = await searchWithoutDigging(bot, goal, budget, movementsOf(bot));
        if (!r || r.status === 'interrupted' || r.status === 'budget')
            break;
        if (r.status === 'success') {
            try {
                if ((await walkWith(bot, goal, movementsOf(bot))) === 'arrived')
                    return true;
            } catch (err) {
                // measured below
            }
            break;
        }
        const end = r.path[r.path.length - 1];
        const before = far();
        if (!end || aim.distanceTo(new Vec3(end.x + 0.5, end.y, end.z + 0.5)) > before - 1)
            break; // the best node brings the bot no nearer
        try {
            await walkWith(bot, new pf.goals.GoalNear(end.x, end.y, end.z, 1), movementsOf(bot));
        } catch (err) {
            // a walk that ends short is measured below
        }
        if (far() > before - 1 || r.status === 'noPath')
            break; // no nearer, or the search had looked at every cell it can reach
    }
    if (bot.interrupt_code)
        return false;
    log(bot, noWayText(point, bot.entity.position, far()));
    noWaySaid.set(bot, Date.now());
    return false;
}

// True when noWayText was said for this bot since `time` (goToPosition then says no second stop line).
function noWaySaidSince(bot, time) {
    const at = noWaySaid.get(bot);
    return Number.isFinite(at) && at >= time;
}

// The walk of goToGoal with the chosen movements: with the old door timer, or through doors while the
// door reflex is on. Resolves as untilStopped; rejects with the error of the walk.
async function walkWith(bot, goal, movements, limitMs = 0) {
    const doorCheckInterval = startDoorInterval(bot);

    bot.pathfinder.setMovements(movements);
    try {
        let walk;
        if (doorCheckInterval === null)
            walk = gotoThroughDoors(bot, goal, movements); // the door reflex is on (v0.1.4.6, F1)
        else
            walk = bot.pathfinder.goto(goal);
        return await untilStopped(bot, walk, limitMs);
    } finally {
        // also when the walk throws: the door check interval is cleaned up, the error goes on
        clearInterval(doorCheckInterval);
    }
}

// v0.1.4.8 (B3, S9): pathfinder.stop() is read only when the bot arrives at a node, so a walk went on
// after !stop. Like gotoGoal of the home pack, the interrupt is watched every 250 ms and the path
// search is ended with setGoal(null). Resolves 'arrived', 'interrupted' or (with limitMs) 'timeout';
// rejects with the error of the walk. A walk that fails because it was stopped counts as interrupted.
const WALK_WATCH_MS = 250;

function stopWalking(bot) {
    try {
        bot.pathfinder.setGoal(null);
    } catch (err) {
        // nothing to stop
    }
    try {
        if (typeof bot.clearControlStates === 'function')
            bot.clearControlStates();
    } catch (err) {
        // nothing to release
    }
}

function untilStopped(bot, walk, limitMs = 0) {
    return new Promise((resolve, reject) => {
        const start = Date.now();
        let done = false;
        let watch = null;
        const finish = (settle, value) => {
            if (done)
                return;
            done = true;
            clearInterval(watch);
            settle(value);
        };
        watch = setInterval(() => {
            const late = limitMs > 0 && Date.now() - start >= limitMs;
            if (!bot.interrupt_code && !late)
                return;
            stopWalking(bot);
            finish(resolve, bot.interrupt_code ? 'interrupted' : 'timeout');
        }, WALK_WATCH_MS);
        Promise.resolve(walk).then(
            () => finish(resolve, bot.interrupt_code ? 'interrupted' : 'arrived'),
            (err) => {
                if (bot.interrupt_code)
                    finish(resolve, 'interrupted');
                else
                    finish(reject, err);
            });
    });
}

// v0.1.4.6 (Amendment 2, F1): while the reflex door_closing of the home pack exists and is on, the
// pathfinder opens doors and gates and the reflex closes them. The toggle timer would fight it.
function doorReflexOn(bot) {
    try {
        return Boolean(bot.modes && bot.modes.exists && bot.modes.exists('door_closing') && bot.modes.isOn('door_closing'));
    } catch (err) {
        return false;
    }
}

// v0.1.4.6 (Amendment 2, F1): with the door reflex on, a walk that made no progress for 3 s within 2
// blocks of a door or gate between the bot and its goal goes through it with passThrough of the home
// pack (open, walk through, close), then the walk goes on. On the real server the path finder opened
// a fence gate and then stood at the corner of the gate for ever.
function goalPoint(goal) {
    if (goal && goal.entity && goal.entity.position)
        return goal.entity.position;
    if (goal && Number.isFinite(goal.x) && Number.isFinite(goal.z))
        return { x: goal.x + 0.5, y: Number.isFinite(goal.y) ? goal.y : 0, z: goal.z + 0.5 }; // sideOf uses x and z
    return null;
}

function doorInTheWay(bot, target) {
    // a door or fence gate within 2 blocks, the bot on one side of it and the target on the other
    if (!target)
        return null;
    for (const door of findOpenables(bot, 2)) {
        const there = sideOf(door, target);
        if (door.kind !== 'trapdoor' && there !== 0 && sideOf(door, bot.entity.position) !== there)
            return door;
    }
    return null;
}

async function passStuckDoor(bot, door) {
    // v0.1.4.8, fix round (X13): the text names what it is: door, gate or trapdoor
    const kind = door.kind === 'gate' || door.kind === 'trapdoor' ? door.kind : 'door';
    log(bot, `I am stuck at the ${kind} at (${door.x}, ${door.y}, ${door.z}). I walk through it.`);
    const result = await passThrough(bot, door, { log: (text) => log(bot, text) }, { allowDig: false });
    return result.ok === true;
}

// v0.1.4.8 (B3, S11): a goal away from a point (GoalInvert, as in moveAway) has no side to walk to,
// so goalPoint() is null for it. The door or gate next to the stuck bot is the way out.
function isAwayGoal(goal) {
    return goal instanceof pf.goals.GoalInvert;
}

function doorNextTo(bot) {
    return findOpenables(bot, 2).find(door => door.kind !== 'trapdoor') ?? null;
}

function isAway(bot, goal) {
    try {
        return goal.isEnd(bot.entity.position.floored());
    } catch (err) {
        return true; // no help without a position
    }
}

// The nearest two doors, gates or trapdoors within 3 blocks: a door or gate is passed with passThrough
// of the home pack (open, walk through, close); a closed trapdoor is opened, the door service closes
// it later. true when the way out changed.
async function openWayOut(bot) {
    const me = bot.entity.position;
    const doors = findOpenables(bot, 3)
        .map(door => ({ door, d: Math.hypot(door.x + 0.5 - me.x, door.y - me.y, door.z + 0.5 - me.z) }))
        .sort((a, b) => a.d - b.d)
        .slice(0, 2)
        .map(entry => entry.door);
    for (const door of doors) {
        if (bot.interrupt_code)
            return false;
        if (door.kind === 'trapdoor') {
            if (door.open || !(await openDoor(bot, door)))
                continue;
            log(bot, `I opened the ${door.name} at (${door.x}, ${door.y}, ${door.z}).`);
            return true;
        }
        if (await passStuckDoor(bot, door))
            return true;
    }
    return false;
}

async function gotoThroughDoors(bot, goal, movements) {
    for (let tries = 0; ; tries++) {
        let stuckAt = null;
        let last = bot.entity.position.clone();
        let since = Date.now();
        const watch = tries < 2 ? setInterval(() => {
            try {
                const pos = bot.entity.position;
                if (pos.distanceTo(last) >= 0.1) {
                    last = pos.clone();
                    since = Date.now();
                }
                else if (stuckAt === null && !bot.interrupt_code && Date.now() - since >= 3000) {
                    stuckAt = isAwayGoal(goal) ? doorNextTo(bot) : doorInTheWay(bot, goalPoint(goal));
                    if (stuckAt)
                        bot.pathfinder.setGoal(null); // goto rejects with GoalChanged
                }
            } catch (err) {
                // the walk goes on without help
            }
        }, 250) : null;
        try {
            await bot.pathfinder.goto(goal);
            return;
        } catch (err) {
            if (stuckAt === null || bot.interrupt_code)
                throw err;
        } finally {
            clearInterval(watch);
        }
        await passStuckDoor(bot, stuckAt);
        if (bot.interrupt_code)
            return;
        bot.pathfinder.setMovements(movements);
    }
}

// v0.1.4.8, fix round (X7): the timer only opens. The path search of mineflayer-pathfinder (patched)
// opens a closed door itself and then heads for the corner of the door block, because it does not
// centre the points of the path behind a door it opens; the bot stands still at the door frame. The
// timer toggled every door next to a bot that stood still for 1.2 s, so it closed the door that the path
// search had just opened; the next path went through a closed door again, and the two swung the door for
// 60 s in 1 of 4 runs of the world test flags_off (the timer and the path search are those of v0.1.4.7).
// A door that stays open lets the path search plan through the open door, and the bot walks through it.
function isOpenBlock(block) {
    try {
        const props = typeof block.getProperties === 'function' ? block.getProperties() : block._properties;
        return props?.open === true || props?.open === 'true';
    } catch (err) {
        return false;
    }
}

let _doorInterval = null;
function startDoorInterval(bot) {
    /**
     * Start helper interval that opens nearby doors if the bot is stuck.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {number} the interval id, or null while the door reflex of the home pack is on.
     **/
    if (_doorInterval) {
        clearInterval(_doorInterval);
        _doorInterval = null;
    }
    if (doorReflexOn(bot)) {
        return null;
    }
    let prev_pos = bot.entity.position.clone();
    let prev_check = Date.now();
    let stuck_time = 0;


    const doorCheckInterval = setInterval(() => {
        const now = Date.now();
        if (bot.entity.position.distanceTo(prev_pos) >= 0.1) {
            stuck_time = 0;
        } else {
            stuck_time += now - prev_check;
        }
        
        if (stuck_time > 1200) {
            // shuffle positions so we're not always opening the same door
            const positions = [
                bot.entity.position.clone(),
                bot.entity.position.offset(0, 0, 1),
                bot.entity.position.offset(0, 0, -1), 
                bot.entity.position.offset(1, 0, 0),
                bot.entity.position.offset(-1, 0, 0),
            ]
            let elevated_positions = positions.map(position => position.offset(0, 1, 0));
            positions.push(...elevated_positions);
            positions.push(bot.entity.position.offset(0, 2, 0)); // above head
            positions.push(bot.entity.position.offset(0, -1, 0)); // below feet
            
            let currentIndex = positions.length;
            while (currentIndex != 0) {
                let randomIndex = Math.floor(Math.random() * currentIndex);
                currentIndex--;
                [positions[currentIndex], positions[randomIndex]] = [
                positions[randomIndex], positions[currentIndex]];
            }
            
            for (let position of positions) {
                let block = bot.blockAt(position);
                if (block && block.name &&
                    !block.name.includes('iron') &&
                    (block.name.includes('door') ||
                     block.name.includes('fence_gate') ||
                     block.name.includes('trapdoor')) &&
                    !isOpenBlock(block))
                {
                    bot.activateBlock(block);
                    break;
                }
            }
            stuck_time = 0;
        }
        prev_pos = bot.entity.position.clone();
        prev_check = now;
    }, 200);
    _doorInterval = doorCheckInterval;
    return doorCheckInterval;
}

export async function goToPosition(bot, x, y, z, min_distance=2) {
    /**
     * Navigate to the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to navigate to. If null, the bot's current x coordinate will be used.
     * @param {number} y, the y coordinate to navigate to. If null, the bot's current y coordinate will be used.
     * @param {number} z, the z coordinate to navigate to. If null, the bot's current z coordinate will be used.
     * @param {number} distance, the distance to keep from the position. Defaults to 2.
     * @returns {Promise<boolean>} true if the position was reached, false otherwise.
     * @example
     * let position = world.world.getNearestBlock(bot, "oak_log", 64).position;
     * await skills.goToPosition(bot, position.x, position.y, position.x + 20);
     **/
    if (x == null || y == null || z == null) {
        log(bot, `Missing coordinates, given x:${x} y:${y} z:${z}`);
        return false;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
        log(bot, `Teleported to ${x}, ${y}, ${z}.`);
        return true;
    }

    const target = new Vec3(x, y, z);
    // v0.1.4.14 (P-29, the play of 2026-11-09): a walk of more than 200 blocks with 10 food points or fewer is announced
    // first and walked without sprinting (the bot sprinted its food away on legs of 450 blocks and starved); below 7 food
    // points no walk of the skills sprints (runRule)
    const began = Date.now();
    const way = bot.entity.position.distanceTo(target);
    const noRun = isLongWay(way, bot.food);
    if (noRun)
        log(bot, longWayText(way, bot.food));
    // v0.1.4.13 (Q7, a correction, no switch): a target more than 3 blocks below is never reached by a bare shaft dug
    // straight down (the shaft of 2026-10-04 killed the owner); stairs, a ladder or a slope are walked. The correction of
    // 2026-10-04: with the depth + 2 ladders in the bag the shaft is dug with a ladder on every block; without them the
    // walk is refused and the bot does not move
    const drop = dropOf(bot.entity.position, target);
    if (drop > SHAFT_RULES.maxDrop && !bot.interrupt_code && await digsShaft(bot, target, min_distance)) {
        const shaft = await ladderShaft(bot, drop);
        if (!shaft)
            return false;
        const distance = bot.entity.position.distanceTo(target);
        if (distance <= min_distance + 1) {
            log(bot, `You have reached ${positionText(bot)}.`);
            return true;
        }
    }
    let nearest = bot.entity.position.distanceTo(target);
    // v0.1.4.14 (P-19, spec 8.3.2, E1): snow (the layer) and snow_block break by hand in the game (minecraft-data lists
    // the shovels as their harvestTools because only the drop needs one: 0.5 s and 1 s by hand), so the check lets the
    // path finder through them without a shovel; "Cannot break snow with current tools" stopped the owner's bot
    const BREAKS_BY_HAND = new Set(['snow', 'snow_block']);
    const checkDigProgress = () => {
        if (bot.targetDigBlock) {
            const targetBlock = bot.targetDigBlock;
            const itemId = bot.heldItem ? bot.heldItem.type : null;
            if (!targetBlock.canHarvest(itemId) && !BREAKS_BY_HAND.has(targetBlock.name)) {
                log(bot, `Pathfinding stopped: Cannot break ${targetBlock.name} with current tools.`);
                bot.pathfinder.stop();
                bot.stopDigging();
            }
        }
        noteWalkProgress();
    };
    // v0.1.4.8 (B3, I1): progress for the reflex unstuck while the path search walks the bot nearer to
    // the goal. A bot that the path search pushes against a wall comes no nearer and notes nothing.
    const noteWalkProgress = () => {
        try {
            const d = bot.entity.position.distanceTo(target);
            if (d <= nearest - WALK_PROGRESS_STEP) {
                nearest = d;
                if (bot.pathfinder.isMoving?.())
                    bot.modes?.noteProgress?.('path');
            }
        } catch (err) {
            // no progress noted
        }
    };
    
    const progressInterval = setInterval(checkDigProgress, 1000);
    if (noRun)
        holdRun(bot); // P-29: the walks of this order do not sprint

    try {
        // v0.1.4.9 (L4 of the play test, "no idea about up and down"; a correction of the path search, no switch):
        // the ladder step when the path search ends with the goal still 2 or more blocks above or below; then the
        // path search once more. The texts stay those of v0.1.4.8. v0.1.4.10 (P6): the path search climbs and
        // descends ladders itself, so the step before it is gone; the step is the fallback.
        const passes = [];
        let failure = null;
        const makeGoal = () => new pf.goals.GoalNear(x, y, z, min_distance);
        if (!bot.interrupt_code) {
            try {
                await walkWatchingLadders(bot, makeGoal, target, passes); // F33: the step mid-walk
            } catch (err) {
                failure = err;
            }
        }
        if (!bot.interrupt_code && ladderGap(bot, target) >= LADDER_GAP && bot.entity.position.distanceTo(target) > min_distance + 1
            && (await ladderTowards(bot, target, passes)).tried && !bot.interrupt_code) {
            failure = null;
            await walkWatchingLadders(bot, makeGoal, target, passes);
        }
        if (failure)
            throw failure;
        clearInterval(progressInterval);
        // v0.1.4.8 (B3, P5): the text names where the bot is, not the goal again
        const distance = bot.entity.position.distanceTo(target);
        if (distance <= min_distance+1) {
            log(bot, `You have reached ${positionText(bot)}.`);
            return true;
        }
        else {
            // v0.1.4.14 (P-19): noWayText of the long way says already where the bot stopped and how far
            if (!noWaySaidSince(bot, began))
                log(bot, `I stopped at ${positionText(bot)}, ${Math.round(distance)} blocks from the goal.`);
            return false;
        }
    } catch (err) {
        log(bot, `Pathfinding stopped: ${err.message}.`);
        clearInterval(progressInterval);
        log(bot, `I stopped at ${positionText(bot)}, ${Math.round(bot.entity.position.distanceTo(target))} blocks from the goal.`);
        return false;
    } finally {
        if (noRun)
            releaseRun(bot);
    }
}

const WALK_PROGRESS_STEP = 0.5; // blocks nearer to the goal than before

// The correction of 2026-10-04 (no switch): a shaft of `depth` blocks straight down only with a ladder on every block.
// With fewer than depth + 2 ladders in the bag: the refusal (`I do not dig a shaft 20 blocks down without ladders: I have
// 6 and need 22. Bring me ladders or show me stairs.`), nothing dug. Else `I dig down 20 blocks with ladders.` and the
// shaft of ladder_shaft.js; a shaft that stops says where and why. true when the shaft reached its depth.
async function ladderShaft(bot, depth) {
    const have = ladderCount(bot);
    const need = laddersNeeded(depth);
    if (have < need) {
        log(bot, noLaddersText(depth, have, need));
        return false;
    }
    log(bot, ladderShaftText(depth));
    const r = await digLadderShaft(bot, depth, { breakAt: breakBlockAt });
    if (!r.ok) {
        log(bot, shaftStoppedText(r.dug, depth, r.at, r.reason));
        return false;
    }
    return true;
}

// v0.1.4.13 (Q7): true when the walk to the target would dig a shaft: the path the walk of goToGoal would take (the
// search with digging made dear first, then the one with digging, each at most 1 s; without a complete path the partial
// one) breaks blocks and stays within 1 block of the vertical line through the feet (isShaftPath of way_logic.js).
// Never throws: a search that fails counts as no shaft (the walk of v0.1.4.12 decides).
const SHAFT_SEARCH_MS = 1000;
async function digsShaft(bot, target, minDistance) {
    try {
        const goal = new pf.goals.GoalNear(target.x, target.y, target.z, minDistance);
        const careful = new pf.Movements(bot);
        careful.placeCost = 2;
        careful.digCost = 10;
        let last = null;
        for (const movements of [careful, new pf.Movements(bot)]) {
            if (bot.interrupt_code)
                return false;
            const result = await Promise.resolve(bot.pathfinder.getPathTo(movements, goal, SHAFT_SEARCH_MS));
            if (result?.status === 'success')
                return isShaftPath(bot.entity.position, target, result.path);
            if (Array.isArray(result?.path) && result.path.length > 0)
                last = result;
        }
        return isShaftPath(bot.entity.position, target, last?.path ?? []);
    } catch (err) {
        return false;
    }
}

function positionText(bot) {
    const p = bot.entity.position;
    return `(${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)})`;
}

export async function goToNearestBlock(bot, blockType,  min_distance=2, range=64) {
    /**
     * Navigate to the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} blockType, the type of block to navigate to.
     * @param {number} min_distance, the distance to keep from the block. Defaults to 2.
     * @param {number} range, the range to look for the block. Defaults to 64.
     * @returns {Promise<boolean>} true if the block was reached, false otherwise.
     * @example
     * await skills.goToNearestBlock(bot, "oak_log", 64, 2);
     * **/
    const MAX_RANGE = 512;
    if (range > MAX_RANGE) {
        log(bot, `Maximum search range capped at ${MAX_RANGE}. `);
        range = MAX_RANGE;
    }
    let block = null;
    if (blockType === 'water' || blockType === 'lava') {
        let blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType && block.metadata === 0, range, 1);
        if (blocks.length === 0) {
            log(bot, `Could not find any source ${blockType} in ${range} blocks, looking for uncollectable flowing instead...`);
            blocks = world.getNearestBlocksWhere(bot, block => block.name === blockType, range, 1);
        }
        block = blocks[0];
    }
    else {
        block = world.getNearestBlock(bot, blockType, range);
    }
    if (!block) {
        log(bot, `Could not find any ${blockType} in ${range} blocks.`);
        return false;
    }
    log(bot, `Found ${blockType} at ${block.position}. Navigating...`);
    await goToPosition(bot, block.position.x, block.position.y, block.position.z, min_distance);
    return true;
}

export async function goToNearestEntity(bot, entityType, min_distance=2, range=64) {
    /**
     * Navigate to the nearest entity of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} entityType, the type of entity to navigate to.
     * @param {number} min_distance, the distance to keep from the entity. Defaults to 2.
     * @param {number} range, the range to look for the entity. Defaults to 64.
     * @returns {Promise<boolean>} true if the entity was reached, false otherwise.
     **/
    let entity = world.getNearestEntityWhere(bot, entity => entity.name === entityType, range);
    if (!entity) {
        log(bot, `Could not find any ${entityType} in ${range} blocks.`);
        return false;
    }
    let distance = bot.entity.position.distanceTo(entity.position);
    log(bot, `Found ${entityType} ${distance} blocks away.`);
    await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z, min_distance);
    return true;
}

// v0.1.4.9 (section 13, part L, F14 of the play test; fixes of W75 and L4): the path search climbs a ladder
// but never descends one, and it stops in the cell of an open trapdoor above a ladder. goToPosition, goToPlayer
// and followPlayer go down or up a column of ladders within 6 blocks with ladderStepTowards (ladder_pass.js, the
// ladder walking of the mining pack, loaded with import() on the first pass): when the path search ends with the
// target still 2 or more blocks above or below (v0.1.4.10, P6: no longer before it, the path search climbs and
// descends ladders itself), and mid-walk when the bot stands still; followPlayer when it stands still. At most 3 passes
// a minute per call. Decision of the owner and the tech lead: a correction of a defect of the path search, so no
// switch (it ran behind routes_pack first); the routes pack keeps its switch for the trail and the routes.
const LADDER_GAP = 2; // blocks of height between the feet of the bot and the target

function ladderGap(bot, target) {
    try {
        return Math.abs(target.y - bot.entity.position.y);
    } catch (err) {
        return 0;
    }
}

function feetCellOf(bot) {
    const p = bot.entity.position;
    return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

// The ladder step of goToPosition and goToPlayer: the text of a pass that failed goes to the log. Never throws.
async function ladderTowards(bot, target, passes, after = null) {
    const step = await ladderStepTowards(bot, target, { after, passes, log: (text) => log(bot, text) });
    // v0.1.4.10: a pass that ran out of time while the bot still arrived (the path search finished the climb)
    // claims no failure: the text is logged only while the target is still 2 or more blocks above or below
    if (step.tried && !step.ok && step.reason !== 'interrupted' && ladderGap(bot, target) >= LADDER_GAP)
        log(bot, step.text);
    return step;
}

// F33 of the journeys (W84, D): the path search plans through the closed trapdoor over a ladder, walks the bot
// to the top of the column and holds it there until the reflex unstuck stops the command; the ladder step after
// the path search never came. The walk of goToPosition and goToPlayer is watched as followPlayer watches its
// own: the bot still in its cell for 3 s (bobbing does not count as moving), the target 2 or more blocks above
// or below and a column near that leads towards it, then the path search is stopped with setGoal(null) for the
// ladder step and started again. At most 3 passes a minute (`passes`); each stop is followed by a walk.
// Rejects with the error of the walk, as goToGoal; returns without a value when the command was stopped.
// v0.1.4.11 (N2): `walk(goal)` walks instead of goToGoal (goToPlayer: without digging, no destructive fallback).
const LADDER_STILL_MS = 3000;

async function walkWatchingLadders(bot, makeGoal, target, passes, after = null, walk = null) {
    let failure = null;
    for (let rounds = 0; rounds <= STEP_RULES.perMinute; rounds++) {
        let wanted = false;
        let cell = feetCellOf(bot);
        let gap = ladderGap(bot, target);
        let since = Date.now();
        const watch = setInterval(() => {
            try {
                const c = feetCellOf(bot);
                const g = ladderGap(bot, target);
                if (c.x !== cell.x || c.z !== cell.z || g < gap - 0.5) {
                    cell = c;
                    gap = g;
                    since = Date.now();
                }
                else if (!wanted && !bot.interrupt_code && Date.now() - since >= LADDER_STILL_MS && g >= LADDER_GAP
                    && ladderWayTowards(bot, target)) {
                    wanted = true;
                    bot.pathfinder.setGoal(null); // goto rejects with GoalChanged
                }
            } catch (err) {
                // the walk goes on without the step
            }
        }, 500);
        failure = null;
        try {
            if (walk)
                await walk(makeGoal());
            else
                await goToGoal(bot, makeGoal());
        } catch (err) {
            failure = err;
        } finally {
            clearInterval(watch);
        }
        if (bot.interrupt_code)
            return;
        if (!wanted)
            break;
        failure = null; // the walk was stopped for the step
        if (!(await ladderTowards(bot, target, passes, after)).tried || bot.interrupt_code)
            break;
    }
    if (failure)
        throw failure;
}


const PLAYER_WAIT_MS = 2000; // F38: how long goToPlayer waits for the entity of the player

// v0.1.4.11 (N2, a correction, no switch): goToPlayer and followPlayer never dig toward the player. Their path search
// has no digging and no destructive fallback. Fix round T3-1: a search that runs out of time is no proof: the bot
// walks the partial path of the search (its best node) toward the player and searches again from there, as long as
// each round brings it 1 block or more nearer; it says that it finds no way and stops only when a round brings it no
// nearer, or when the search has looked at every cell it can reach (noPath, no limit on the length of the way). A
// walk of these two that enters a cave (open air 3 wide and 3 high around the bot under a natural ceiling, in no
// saved area, no block the bot placed within 8 blocks), while the player is not under such a ceiling himself, stops
// once and says so. Other walks keep the fallback of goToGoal.
// F20: true when the bot hangs at the top of a column of ladders: not on the ground, its feet in the open trapdoor
// over it (lower in the column the ladder step of the follow helps). Never throws.
function hangsInColumn(bot) {
    try {
        if (bot.entity?.onGround === true)
            return false;
        const b = bot.blockAt(bot.entity.position.floored());
        if (!b || typeof b.name !== 'string')
            return false;
        const props = (typeof b.getProperties === 'function' ? b.getProperties() : b._properties) ?? {};
        return b.name.endsWith('_trapdoor') && (props.open === true || props.open === 'true');
    } catch (err) {
        return false;
    }
}

// F20: out of the open trapdoor at the top of a column toward a point: look at it, jump and walk forward for at most
// 1.2 s, until the bot stands on the ground out of the trapdoor. Never throws.
// F22 (W88, C2, two runs): the path search took the bot out of the trapdoor toward the player and wedged it there,
// the feet at 60.7 to 60.8 under the floor at 61 and the body 0.02 into the floor block beside: no control moved it
// for 2.7 s (the jump toward the player of F20, and a climb against the ladder wall, did nothing) and the follow
// stood for 13 s, until the path search planned a way out to another side; that way took the bot out at once. Now
// the bot walks (the path search, `movements` without digging, at most 3 s) to the free cell beside the top of the
// column nearest to the point: feet and head free, a solid block under it, never the side the bot is wedged
// against (its middle 0.15 or more off the middle of the cell toward it). Without such a cell, the jump of F20.
// The caller stops the follow before and sets it again after.
const CLIMB_OUT = { outMs: 1200, walkMs: 3000, lean: 0.15 };
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]];

function exitCellsOf(bot, cell, point) {
    const p = bot.entity.position;
    const free = (x, y, z) => bot.blockAt(new Vec3(x, y, z))?.boundingBox === 'empty';
    const out = [];
    for (const [dx, dz] of SIDES) {
        const lean = dx !== 0 ? (p.x - (cell.x + 0.5)) * dx : (p.z - (cell.z + 0.5)) * dz;
        if (lean >= CLIMB_OUT.lean)
            continue; // the side the bot is wedged against
        const x = cell.x + dx, y = cell.y + 1, z = cell.z + dz;
        if (free(x, y, z) && free(x, y + 1, z) && bot.blockAt(new Vec3(x, y - 1, z))?.boundingBox === 'block')
            out.push({ x, y, z });
    }
    return out.sort((a, b) => Math.hypot(a.x + 0.5 - point.x, a.z + 0.5 - point.z) - Math.hypot(b.x + 0.5 - point.x, b.z + 0.5 - point.z));
}

async function climbOutToward(bot, point, movements = null) {
    const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    try {
        const exit = exitCellsOf(bot, bot.entity.position.floored(), point)[0];
        if (exit) {
            try {
                await walkWith(bot, new pf.goals.GoalBlock(exit.x, exit.y, exit.z), movements ?? noDigMovements(bot), CLIMB_OUT.walkMs);
            } catch (err) {
                // measured below
            }
            if (bot.interrupt_code || !hangsInColumn(bot))
                return;
        }
        const p = bot.entity.position;
        bot.setControlState('sneak', false);
        await bot.lookAt(new Vec3(point.x, p.y + 1.6, point.z), true);
        bot.setControlState('forward', true);
        bot.setControlState('jump', true);
        const end = Date.now() + CLIMB_OUT.outMs;
        while (Date.now() < end && !bot.interrupt_code) {
            await wait(50);
            if (bot.entity.onGround && !hangsInColumn(bot) && bot.blockAt(bot.entity.position.floored())?.name?.endsWith('_trapdoor') !== true)
                break;
        }
    } catch (err) {
        // the follow goes on
    } finally {
        try {
            bot.setControlState('jump', false);
            bot.setControlState('forward', false);
        } catch (err) {
            // nothing to release
        }
    }
}

const NO_WAY_TO_PLAYER = 'I find no way to you from here without digging. Come closer or tell me to dig.';
// the search for a way without digging: think time of one round, rounds at most, the progress a round must make,
// how often a follow that stands still asks again
const PLAYER_SEARCH = { timeoutMs: 10000, totalMs: 20000, rounds: 30, progress: 1, everyMs: 5000, doorRange: 4 };
const CAVE_RULES = { placedRange: 8, ceiling: 24, againRange: 16, againMs: 600000, everyMs: 500 };
const caveStops = new WeakMap(); // bot -> { x, y, z, at }: the last stop at a cave; "go on" walks past it

function caveText(at) {
    return `I stopped at (${at.x}, ${at.y}, ${at.z}): ahead is a cave. Tell me to go on if you want.`;
}

function noDigMovements(bot) {
    const movements = new pf.Movements(bot);
    movements.canDig = false;
    return keepOutRule(bot, runRule(bot, movements)); // v0.1.4.14 (P-29): no sprint below 7 food points; v0.1.4.16 (F10): the keep-out
}

// The walk of goToPlayer: without digging, as goToGoal walks once it has chosen its movements.
async function walkWithoutDigging(bot, goal) {
    if (bot.interrupt_code)
        return false;
    return (await walkWith(bot, goal, noDigMovements(bot))) === 'arrived';
}

// One search without digging from where the bot stands, with no limit on the length of the way and at most 10 s:
// { status, path } (status success, noPath, timeout or interrupted; path the complete path, or the partial one to the
// best node), null when the bot has no search to ask. Never throws.
// F15: `budget` ({ leftMs }) bounds the time of all the searches of one order (20 s; the walks and climbs between
// them do not count); a search that finds it spent answers { status: 'budget' }. While it runs, bot.searching is
// true: the mode unstuck does not count that time (a bot that stands still while it thinks is not stuck;
// stuckSample of modes.js).
async function searchWithoutDigging(bot, goal, budget = null, withMovements = null) {
    const left = budget ? budget.leftMs : Infinity;
    if (left <= 0)
        return { status: 'budget', path: [] };
    const timeout = Math.min(PLAYER_SEARCH.timeoutMs, left);
    const began = Date.now();
    bot.searching = true;
    try {
        const finder = bot.pathfinder;
        const movements = withMovements ?? noDigMovements(bot); // v0.1.4.16 (F7): the leaves-only movements of a canopy
        if (typeof finder?.getPathFromTo === 'function') {
            const search = finder.getPathFromTo(movements, bot.entity.position, goal, { timeout, searchRadius: -1 });
            const end = Date.now() + timeout + 200;
            let result = null;
            for (;;) {
                const step = search.next();
                if (step.done)
                    break;
                result = step.value?.result ?? null;
                if (result?.status !== 'partial')
                    break;
                if (Date.now() > end) {
                    result = { status: 'timeout', path: result.path }; // the search is bounded here too
                    break;
                }
                await new Promise(resolve => setImmediate(resolve));
                if (bot.interrupt_code)
                    return { status: 'interrupted', path: [] };
            }
            if (result?.status === 'timeout' && budget && budget.leftMs - (Date.now() - began) <= 0)
                return { status: 'budget', path: Array.isArray(result.path) ? result.path : [] };
            return result ? { status: result.status, path: Array.isArray(result.path) ? result.path : [] } : null;
        }
        if (typeof finder?.getPathTo === 'function') {
            const result = await finder.getPathTo(movements, goal, timeout);
            return result ? { status: result.status, path: Array.isArray(result.path) ? result.path : [] } : null;
        }
        return null;
    } catch (err) {
        return null;
    } finally {
        bot.searching = false;
        if (budget)
            budget.leftMs -= Date.now() - began;
    }
}

// T3-1: toward the player round by round, without digging. 'way': the search found a complete path from where the
// bot now stands; 'none': it found no path at all, or a round brought the bot less than 1 block nearer; 'unknown': the
// bot has no search to ask, or 30 rounds went by; 'stopped': interrupted, or the cave watch stopped a walk.
// F5 of the fix round: the path search opens a closed door only on a level step (getMoveForward); a jump up into a
// closed door (the descent of the base up into the room, whose double door stands one block above the last step)
// has no move, so the search without digging found no path at all. Where the search ends without a way, the closed
// doors, gates and trapdoors within 4 blocks of the bot that lie nearer to the player than the bot are opened (each
// once per order, reserved with the door service for 20 s so that it does not close them before the bot passes),
// and the search runs again. Returns the number opened. Never throws.
async function openTowardPlayer(bot, player, opened) {
    let count = 0;
    try {
        const me = bot.entity.position;
        const away = me.distanceTo(player.position);
        const doors = findOpenables(bot, PLAYER_SEARCH.doorRange)
            .filter(d => !d.open && !opened.has(`${d.x},${d.y},${d.z}`)
                && player.position.distanceTo(new Vec3(d.x + 0.5, d.y, d.z + 0.5)) < away)
            .sort((a, b) => me.distanceTo(new Vec3(a.x + 0.5, a.y, a.z + 0.5)) - me.distanceTo(new Vec3(b.x + 0.5, b.y, b.z + 0.5)));
        for (const door of doors) {
            if (bot.interrupt_code)
                break;
            opened.add(`${door.x},${door.y},${door.z}`);
            reserveDoor(bot, door, 20000);
            noteTowardReserved(bot, door, sideOf(door, me));
            if (await openDoor(bot, door))
                count++;
        }
    } catch (err) {
        // the search decides without them
    }
    return count;
}

// F9 of the fix round: where the search finds no way at all (a column of ladders whose lowest rung is 2 blocks above
// the floor: the path search cannot get onto it), the ladder step of v0.1.4.9 toward the player (ladderTowards: the
// column within 6 blocks that leads toward his height; enterColumn places the missing ladders when the bot carries
// some), then the search again. True when the pass brought the bot 1 block or more nearer to the player.
async function ladderTowardPlayer(bot, player, ladder) {
    try {
        if (!ladder || ladderGap(bot, player.position) < LADDER_GAP)
            return false;
        const before = bot.entity.position.distanceTo(player.position);
        const step = await ladderTowards(bot, player.position, ladder.passes, ladder.username);
        return step.tried && !bot.interrupt_code && bot.entity.position.distanceTo(player.position) <= before - PLAYER_SEARCH.progress;
    } catch (err) {
        return false;
    }
}

// `first`: the result of a search the caller made already from where the bot stands; `ladder`: { passes, username }
// for the ladder step of F9 (the passes of the call, at most 3 a minute).
// `budget`: { leftMs } of the order (F15: at most 20 s of search in all before the text of no way).
async function approachWithoutDigging(bot, player, distance, cave = null, first = null, ladder = null, budget = null) {
    const opened = new Set(); // F5: the openables opened in this order
    const spend = budget ?? { leftMs: PLAYER_SEARCH.totalMs };
    let retried = false; // F21: the one search more after a timeout without progress
    for (let round = 0; round < PLAYER_SEARCH.rounds; round++) {
        if (bot.interrupt_code || cave?.at)
            return 'stopped';
        const r = round === 0 && first ? first : await searchWithoutDigging(bot, new pf.goals.GoalFollow(player, distance), spend);
        if (!r)
            return 'unknown';
        if (r.status === 'budget')
            return bot.interrupt_code ? 'stopped' : 'none'; // F15: the owner waits at most 20 s for the answer
        if (r.status === 'success')
            return 'way';
        if (r.status === 'interrupted' || bot.interrupt_code)
            return 'stopped';
        // noPath or timeout: the path to the best node of the search (on noPath the nearest cell it could reach)
        const before = bot.entity.position.distanceTo(player.position);
        const end = r.path[r.path.length - 1];
        const nearer = end && player.position.distanceTo(new Vec3(end.x + 0.5, end.y, end.z + 0.5)) <= before - PLAYER_SEARCH.progress;
        if (nearer) {
            try {
                await walkWith(bot, new pf.goals.GoalNear(end.x, end.y, end.z, 1), noDigMovements(bot));
            } catch (err) {
                // a walk that ends short is measured below
            }
            if (bot.interrupt_code || cave?.at)
                return 'stopped';
        }
        const moved = bot.entity.position.distanceTo(player.position) <= before - PLAYER_SEARCH.progress;
        if (r.status === 'noPath' || !moved) {
            // F5: at the end of what the search reaches, a closed door toward the player is opened and the search runs again
            if (await openTowardPlayer(bot, player, opened) > 0)
                continue;
            if (bot.interrupt_code || cave?.at)
                return 'stopped';
            // F9: a column of ladders toward the player that the path search cannot get onto
            if (await ladderTowardPlayer(bot, player, ladder))
                continue;
            if (bot.interrupt_code || cave?.at)
                return 'stopped';
            // F21 (W84, D): a search that ran out of time with no node nearer to the player is no proof; it is asked
            // once more with what is left of the 20 s of search before the text
            if (r.status === 'timeout' && !nearer && !retried) {
                retried = true;
                continue;
            }
            return 'none';
        }
    }
    return 'unknown';
}

const BUILT_PREFIXES = ['smooth_', 'polished_', 'cut_', 'chiseled_', 'cobble', 'mossy_cobble', 'infested_'];
const NATURAL_CEILING = /(^stone|deepslate|^dirt|gravel|granite|diorite|andesite|tuff|calcite|_ore|^clay|sand$|sandstone|netherrack|basalt|bedrock|dripstone_block|^mud$|moss_block|^obsidian|coarse_dirt|rooted_dirt|amethyst_block|^grass_block)$/;

// A natural block of the rock around a cave (stone, deepslate, dirt, ores ...); no built block.
function isNaturalCeiling(bot, name) {
    if (typeof name !== 'string' || BUILT_PREFIXES.some(p => name.startsWith(p)) || !NATURAL_CEILING.test(name))
        return false;
    try {
        return bot.areaGuard?.isBuilt?.(name) !== true;
    } catch (err) {
        return true;
    }
}

function openForCave(bot, x, y, z) {
    const b = bot.blockAt(new Vec3(x, y, z));
    return Boolean(b) && b.boundingBox === 'empty' && b.name !== 'water' && b.name !== 'lava' && b.name !== 'bubble_column';
}

// True when the first block above (x, y, z) that is not open, within 24 blocks, is natural rock: under the ground.
function underRock(bot, x, y, z) {
    for (let dy = 0; dy <= CAVE_RULES.ceiling; dy++) {
        const b = bot.blockAt(new Vec3(x, y + dy, z));
        if (!b)
            return false;
        if (b.boundingBox === 'empty')
            continue;
        return isNaturalCeiling(bot, b.name);
    }
    return false;
}

// v0.1.4.16 (F10): the known mine that holds a position, through the context: ctx.mines.mineAt(pos) when the store gives
// one, else the mining pack's mineAt (ctx.mining.mineAt(mines, pos) over the mines of the dimension of the bot). Never throws.
function knownMineAt(bot, pos, ctx) {
    try {
        const mines = ctx?.mines;
        if (typeof mines?.mineAt === 'function')
            return mines.mineAt(pos) ?? null;
        const packMineAt = ctx?.mining?.mineAt;
        if (typeof packMineAt === 'function' && typeof mines?.list === 'function')
            return packMineAt(mines.list(bot?.game?.dimension) ?? [], pos) ?? null;
    } catch (err) {
        // without the mines nothing is a mine
    }
    return null;
}

// v0.1.4.16 (F10): the saved area that holds a position: the guard's view (bot.areaGuard.areaAt), else the areas of the
// context (ctx.areas: a list, a function that gives one, or a store with list()). Never throws.
function savedAreaAt(bot, pos, ctx) {
    try {
        const fromGuard = bot?.areaGuard?.areaAt?.(pos);
        if (fromGuard)
            return fromGuard;
        let list = ctx?.areas;
        if (typeof list === 'function')
            list = list();
        if (list && typeof list.list === 'function')
            list = list.list();
        if (Array.isArray(list)) {
            const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
            return list.find((a) => a?.min && a?.max && x >= Math.min(a.min.x, a.max.x) && x <= Math.max(a.min.x, a.max.x)
                && y >= Math.min(a.min.y, a.max.y) && y <= Math.max(a.min.y, a.max.y)
                && z >= Math.min(a.min.z, a.max.z) && z <= Math.max(a.min.z, a.max.z)) ?? null;
        }
    } catch (err) {
        // without the areas nothing is saved
    }
    return null;
}

// v0.1.4.16 (F10, R-13 and the caves row: two deaths in caves under the old mine): collectBlock takes the blocks in a cave
// last and says once that it goes carefully (never a refusal: the owner's rule). A cave: an open cell beside the block (one
// of its six faces; for an open cell the cell itself) whose first block above that is not open, within 24 blocks, is natural
// rock (isNaturalCeiling of the CAVE_RULES: stone, deepslate, dirt, ores ...; never a built block, never leaves, never the
// sky). A block in the floor, the wall or the ceiling of a cave is in it; a stone buried in the rock with no open cell
// beside it is not (the bot digs to it as before), nor a block under the sky or under a canopy. Never a cave: a position in
// a saved area (bot.areaGuard.areaAt or ctx.areas: a basement, a cave room the owner saved) or in a known mine
// (ctx.mines.mineAt(pos), or the mining pack's mineAt through ctx.mining, optional chaining), and nothing while the bot
// itself stands in a saved area or a known mine. Never throws.
export function inCave(bot, pos, ctx = null) {
    /**
     * True when a block position lies in a cave: an open cell beside it has natural rock above it and no sky, and neither the block nor you are in a saved area or a known mine.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} pos, the block position.
     * @param {object} ctx, the pack context (areas, mines) when you have one; null without.
     * @returns {boolean} true for a block in a cave.
     * @example
     * if (skills.inCave(bot, block.position)) { ... }
     **/
    try {
        if (!bot || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z))
            return false;
        const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
        const me = bot.entity?.position;
        const feet = me ? { x: Math.floor(me.x), y: Math.floor(me.y + 0.01), z: Math.floor(me.z) } : null;
        if (savedAreaAt(bot, { x, y, z }, ctx) || knownMineAt(bot, { x, y, z }, ctx))
            return false;
        if (feet && (savedAreaAt(bot, feet, ctx) || knownMineAt(bot, feet, ctx)))
            return false;
        const cells = openForCave(bot, x, y, z) ? [[x, y, z]]
            : [[x + 1, y, z], [x - 1, y, z], [x, y + 1, z], [x, y - 1, z], [x, y, z + 1], [x, y, z - 1]].filter(([cx, cy, cz]) => openForCave(bot, cx, cy, cz));
        return cells.some(([cx, cy, cz]) => underRock(bot, cx, cy, cz));
    } catch (err) {
        return false;
    }
}

// The cell of a cave at the feet (N2), or null: open air 3 wide and 3 high around the feet, natural rock above, in
// no saved area, and no block the bot placed (placed.json, through bot.areaGuard) within 8 blocks. Never throws.
function caveAt(bot, pos) {
    try {
        const x = Math.floor(pos.x);
        const y = Math.floor(pos.y + 0.01);
        const z = Math.floor(pos.z);
        for (let dx = -1; dx <= 1; dx++)
            for (let dz = -1; dz <= 1; dz++)
                for (let dy = 0; dy <= 2; dy++)
                    if (!openForCave(bot, x + dx, y + dy, z + dz))
                        return null;
        if (!underRock(bot, x, y + 3, z))
            return null;
        const guard = bot.areaGuard;
        if (guard?.areaAt?.({ x: x + 0.5, y, z: z + 0.5 }))
            return null;
        if (typeof guard?.placedByBot === 'function') {
            const r = CAVE_RULES.placedRange;
            for (let dx = -r; dx <= r; dx++)
                for (let dy = -r; dy <= r; dy++)
                    for (let dz = -r; dz <= r; dz++)
                        if (guard.placedByBot({ x: x + dx, y: y + dy, z: z + dz }))
                            return null;
        }
        return { x, y, z };
    } catch (err) {
        return null;
    }
}

// True when the player stands under natural rock: the goal is in the cave (or underground with it).
function playerUnderRock(bot, pos) {
    try {
        return underRock(bot, Math.floor(pos.x), Math.floor(pos.y + 0.01) + 2, Math.floor(pos.z));
    } catch (err) {
        return false;
    }
}

// The cave watch of one walk of goToPlayer or followPlayer (N2): every 500 ms, the first cave cell the bot enters
// while the player is not under rock ends the walk once (setGoal(null)); `at` is that cell. Not when the walk
// started in a cave, nor within 16 blocks of the last stop at a cave of the last 10 minutes (the player said go on).
// check() looks once (followPlayer); start() watches with a timer that stop() clears (goToPlayer).
function caveWatch(bot, playerPos) {
    const me = bot.entity.position;
    const last = caveStops.get(bot);
    const passed = last && Date.now() - last.at <= CAVE_RULES.againMs
        && Math.hypot(me.x - last.x, me.y - last.y, me.z - last.z) <= CAVE_RULES.againRange;
    const watch = { at: null, off: Boolean(passed) || caveAt(bot, me) !== null, timer: null };
    watch.check = () => {
        if (watch.off || watch.at || bot.interrupt_code)
            return watch.at;
        const cell = caveAt(bot, bot.entity.position);
        if (cell && !playerUnderRock(bot, playerPos())) {
            watch.at = cell;
            caveStops.set(bot, { ...cell, at: Date.now() });
            try {
                bot.pathfinder.setGoal(null); // goto rejects with GoalChanged
            } catch (err) {
                // the walk ends by itself
            }
        }
        return watch.at;
    };
    watch.start = () => {
        if (!watch.off)
            watch.timer = setInterval(watch.check, CAVE_RULES.everyMs);
        return watch;
    };
    watch.stop = () => clearInterval(watch.timer);
    return watch;
}

// v0.1.4.12 (G5): the text for a player without an entity after the wait, with the other players of the list.
function noPlayerText(bot, username) {
    const others = Object.keys(bot.players ?? {}).filter((name) => name && name !== bot.username);
    const seen = others.length > 0 ? `The players I see: ${others.join(', ')}.` : 'I see no other player.';
    return `I see no player "${username}". ${seen}`;
}

async function playerEntity(bot, username, waitMs) {
    const end = Date.now() + waitMs;
    for (;;) {
        const entity = bot.players?.[username]?.entity ?? null;
        if (entity || bot.interrupt_code || Date.now() >= end)
            return entity;
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

export async function goToPlayer(bot, username, distance=3) {
    /**
     * Navigate to the given player.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to navigate to.
     * @param {number} distance, the goal distance to the player.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.goToPlayer(bot, "player");
     **/
    if (bot.username === username) {
        log(bot, `You are already at ${username}.`);
        return true;
    }
    if (bot.modes.isOn('cheat')) {
        bot.chat('/tp @s ' + username);
        log(bot, `Teleported to ${username}.`);
        return true;
    }

    bot.modes.pause('self_defense');
    bot.modes.pause('cowardice');
    // F38 of the journeys (W82): right after the player moved between floors their entity was not loaded for a
    // moment and "come here" answered "Could not find" at once. The entity is awaited for up to 2 s.
    let player = await playerEntity(bot, username, PLAYER_WAIT_MS);
    if (!player) {
        if (!bot.interrupt_code)
            log(bot, noPlayerText(bot, username)); // v0.1.4.12 (G5)
        return false;
    }

    distance = Math.max(distance, 0.5);
    const goal = new pf.goals.GoalFollow(player, distance);

    // v0.1.4.11 (N2, T3-1): no digging toward the player; along partial paths while they bring the bot nearer; without
    // a way the bot says so and stops
    const cave = caveWatch(bot, () => player.position).start();
    const passes = []; // the ladder passes of this call (at most 3 a minute)
    let way;
    try {
        way = await approachWithoutDigging(bot, player, distance, cave, null, { passes, username });
    } catch (err) {
        way = 'unknown';
    }
    if (way === 'stopped' || bot.interrupt_code || cave.at) {
        cave.stop();
        if (cave.at && !bot.interrupt_code) {
            log(bot, caveText(cave.at));
            return false;
        }
        return;
    }
    if (way === 'none') {
        cave.stop();
        log(bot, NO_WAY_TO_PLAYER);
        return false;
    }
    if (way === 'way')
        log(bot, `Found non-destructive path.`); // the line of goToGoal, which goToPlayer no longer calls
    const walk = (g) => walkWithoutDigging(bot, g);

    // v0.1.4.9 (section 13, F14; W75, L1): the ladder step when the path search ends with the player still 2 or
    // more blocks above or below, then the path search once more. v0.1.4.10 (P6): no step before the path search,
    // which climbs and descends ladders itself; the step is the fallback.
    let failure = null;
    try {
        try {
            await walkWatchingLadders(bot, () => goal, player.position, passes, username, walk); // F33: the step mid-walk
        } catch (err) {
            failure = err;
        }
        if (!cave.at && !bot.interrupt_code && ladderGap(bot, player.position) >= LADDER_GAP
            && (await ladderTowards(bot, player.position, passes, username)).tried) {
            if (bot.interrupt_code)
                return;
            failure = null;
            try {
                await walkWatchingLadders(bot, () => goal, player.position, passes, username, walk);
            } catch (err) {
                failure = err;
            }
        }
    } finally {
        cave.stop();
        releasePassedToward(bot, true); // v0.1.4.14 (W116): the walk ends, so do the reservations of its approach
    }
    if (cave.at && !bot.interrupt_code) {
        log(bot, caveText(cave.at));
        return false;
    }
    if (failure && !bot.interrupt_code && failure.name === 'NoPath') {
        log(bot, NO_WAY_TO_PLAYER); // N2: the walk found no way without digging
        return false;
    }
    if (failure)
        throw failure;
    if (bot.interrupt_code)
        return;

    // W75, L1: "reached" only within the asked distance, measured as the goal of the path search measures it
    const near = bot.entity.position.floored().distanceTo(player.position.floored());
    if (near <= distance)
        log(bot, `You have reached ${username}.`);
    else
        log(bot, `I stopped at ${positionText(bot)}, ${Math.round(bot.entity.position.distanceTo(player.position))} blocks from ${username}.`);
}

export async function followPlayer(bot, username, distance=4) {
    /**
     * Follow the given player endlessly. Will not return until the code is manually stopped.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} username, the username of the player to follow.
     * @returns {Promise<boolean>} true if the player was found, false otherwise.
     * @example
     * await skills.followPlayer(bot, "player");
     **/
    let player = bot.players[username].entity
    if (!player)
        return false;

    // v0.1.4.11 (N2, T3-1): the follow never digs toward the player; along partial paths while they bring the bot
    // nearer; without a way it says so and stops
    const move = noDigMovements(bot);
    const cave = caveWatch(bot, () => player.position).start();
    let hang_since = null; // F20: since when the bot hangs in the open trapdoor at the top of a column
    let hang_tries = 0; // F20: the climbs out since the bot last stood on the ground
    const ladder_passes = []; // the times of the passes of the last minute
    let way;
    try {
        way = await approachWithoutDigging(bot, player, distance, cave, null, { passes: ladder_passes, username });
    } catch (err) {
        way = 'unknown';
    } finally {
        cave.stop();
    }
    if (cave.at && !bot.interrupt_code) {
        log(bot, caveText(cave.at));
        return false;
    }
    if (way === 'none' && !bot.interrupt_code) {
        log(bot, NO_WAY_TO_PLAYER);
        return false;
    }
    let way_checked = Date.now();
    bot.pathfinder.setMovements(move);
    let doorCheckInterval = startDoorInterval(bot);

    bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
    log(bot, `You are now actively following player ${username}.`);

    // v0.1.4.6 (Amendment 2, F1): with the door reflex on, a door or gate the bot is stuck at is passed with passThrough
    let stuck_pos = bot.entity.position.clone();
    let stuck_since = Date.now();
    let door_helps = 0;
    // v0.1.4.9 (section 13, F14): the ladder step (a correction, no switch). Its own clock of standing still: the one
    // of the doors restarts near the player. W75, L2: the clock looks at the cell of the feet (x and z) and at the
    // progress towards the height of the player, so that bobbing under a closed trapdoor counts as standing still;
    // a player 2 or more blocks above or below with a column within 6 blocks is the trigger, at any distance.
    let still_cell = feetCellOf(bot);
    let still_gap = ladderGap(bot, player.position);
    let still_since = Date.now();
    let player_at = player.position.clone(); // v0.1.4.10 (P6): where the player was half a second ago
    const ladder_failures = new Set(); // the texts of failed passes, each written once

    while (!bot.interrupt_code) {
        await new Promise(resolve => setTimeout(resolve, 500));
        releasePassedToward(bot); // v0.1.4.14 (W116): the gates and doors the approach opened, once passed
        // in cheat mode, if the distance is too far, teleport to the player
        const distance_from_player = bot.entity.position.distanceTo(player.position);

        { // the ladder step
            const cell = feetCellOf(bot);
            const gap = ladderGap(bot, player.position);
            // still_gap is the smallest height difference since the clock started: bobbing does not beat it
            // v0.1.4.10 (P6): the clock runs only while the player is 2 or more blocks above or below and stands still, so
            // that the path search, which climbs and descends ladders itself, has its 3 s before the fallback step (a
            // player still on the ladder is followed by the path search once it is out)
            const player_moved = player.position.distanceTo(player_at) >= 0.3;
            player_at = player.position.clone();
            if (cell.x !== still_cell.x || cell.z !== still_cell.z || gap < still_gap - 0.5 || gap < LADDER_GAP || player_moved) {
                still_cell = cell;
                still_gap = gap;
                still_since = Date.now();
            }
            const idle = Date.now() - still_since >= 3000 || !bot.pathfinder.goal;
            // v0.1.4.10 (P6): a stop clears the goal of the path search; that is no reason for the step
            if (idle && gap >= LADDER_GAP && !bot.interrupt_code) {
                // the path search is stopped only when a pass begins
                const step = await ladderStepTowards(bot, player.position, { after: username, passes: ladder_passes,
                    log: (text) => log(bot, text), onPass: () => bot.pathfinder.setGoal(null) });
                if (bot.interrupt_code)
                    break;
                if (step.tried) {
                    if (!step.ok && !ladder_failures.has(step.text) && ladderGap(bot, player.position) >= LADDER_GAP) {
                        ladder_failures.add(step.text); // a pass that ran out of time while the bot arrived claims no failure
                        log(bot, step.text);
                    }
                    bot.pathfinder.setMovements(move);
                    bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
                    still_cell = feetCellOf(bot);
                    still_gap = ladderGap(bot, player.position);
                    still_since = Date.now();
                    stuck_pos = bot.entity.position.clone();
                    stuck_since = still_since;
                    continue;
                }
            }
        }

        const teleport_distance = 100;
        const ignore_modes_distance = 30;
        const nearby_distance = distance + 2;

        // v0.1.4.11, F20 (W88): the follow goal is met within its distance, also with the bot hanging in the open
        // trapdoor at the top of a column of ladders under the player: the path search then holds it there. A bot that
        // hangs there for 1 s while the player stands above it climbs out toward him (at most 3 times until it stands).
        if (hangsInColumn(bot) && player.position.y >= bot.entity.position.y - 0.5) {
            if (hang_since === null)
                hang_since = Date.now();
            else if (Date.now() - hang_since >= 1000 && hang_tries < 3) {
                // out of the trapdoor toward the player as a player does. F22: the path search is stopped for it (it
                // set its controls back every tick; its stop holds the bot on the ladder) and set again after it
                hang_tries++;
                bot.pathfinder.setGoal(null);
                await climbOutToward(bot, player.position, move);
                if (bot.interrupt_code)
                    break;
                bot.pathfinder.setMovements(move);
                bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
                hang_since = null;
                still_cell = feetCellOf(bot);
                still_gap = ladderGap(bot, player.position);
                still_since = Date.now();
            }
        }
        else {
            hang_since = null;
            if (bot.entity.onGround)
                hang_tries = 0;
        }
        // v0.1.4.11 (N2): a follow that enters a cave stops once and says so
        if (cave.check()) {
            log(bot, caveText(cave.at));
            clearInterval(doorCheckInterval);
            releasePassedToward(bot, true);
            return false;
        }
        // v0.1.4.11 (N2): a bot that stands still away from the player asks the path search, at most every 5 s,
        // whether a walk without digging is left; when none is, it says so and stops
        if (distance_from_player > nearby_distance && bot.entity.position.distanceTo(stuck_pos) < 0.1
            && Date.now() - stuck_since >= 3000 && Date.now() - way_checked >= PLAYER_SEARCH.everyMs) {
            way_checked = Date.now();
            // a complete way: the follow goes on as it is; none at all: stop; a partial one: the follow is stopped for
            // the rounds of the partial paths (T3-1), then set again
            const budget = { leftMs: PLAYER_SEARCH.totalMs };
            const first = await searchWithoutDigging(bot, new pf.goals.GoalFollow(player, distance), budget);
            if (bot.interrupt_code)
                break;
            if (first && first.status !== 'success') {
                bot.pathfinder.setGoal(null);
                cave.start();
                let again;
                try {
                    again = await approachWithoutDigging(bot, player, distance, cave, first, { passes: ladder_passes, username }, budget);
                } catch (err) {
                    again = 'unknown';
                } finally {
                    cave.stop();
                }
                if (bot.interrupt_code)
                    break;
                if (cave.at || again === 'none') {
                    log(bot, cave.at ? caveText(cave.at) : NO_WAY_TO_PLAYER);
                    clearInterval(doorCheckInterval);
                    releasePassedToward(bot, true);
                    return false;
                }
                bot.pathfinder.setMovements(move);
                bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
                stuck_pos = bot.entity.position.clone();
                stuck_since = Date.now();
            }
        }

        if (bot.entity.position.distanceTo(stuck_pos) >= 0.1 || distance_from_player <= nearby_distance) {
            stuck_pos = bot.entity.position.clone();
            stuck_since = Date.now();
            if (distance_from_player <= nearby_distance)
                door_helps = 0;
        }
        else if (doorCheckInterval === null && door_helps < 3 && Date.now() - stuck_since >= 3000 && doorReflexOn(bot)) {
            const door = doorInTheWay(bot, player.position);
            if (door) {
                door_helps++;
                bot.pathfinder.setGoal(null);
                await passStuckDoor(bot, door);
                if (bot.interrupt_code)
                    break;
                bot.pathfinder.setMovements(move);
                bot.pathfinder.setGoal(new pf.goals.GoalFollow(player, distance), true);
                stuck_pos = bot.entity.position.clone();
                stuck_since = Date.now();
            }
        }

        if (distance_from_player > teleport_distance && bot.modes.isOn('cheat')) {
            // teleport with cheat mode
            await goToPlayer(bot, username);
        }
        else if (distance_from_player > ignore_modes_distance) {
            // these modes slow down the bot, and we want to catch up
            bot.modes.pause('item_collecting');
            bot.modes.pause('hunting');
            bot.modes.pause('torch_placing');
        }
        else if (distance_from_player <= ignore_modes_distance) {
            bot.modes.unpause('item_collecting');
            bot.modes.unpause('hunting');
            bot.modes.unpause('torch_placing');
        }

        if (distance_from_player <= nearby_distance) {
            clearInterval(doorCheckInterval);
            doorCheckInterval = null;
            bot.modes.pause('unstuck');
            bot.modes.pause('elbow_room');
        }
        else {
            if (!doorCheckInterval) {
                doorCheckInterval = startDoorInterval(bot);
            }
            bot.modes.unpause('unstuck');
            bot.modes.unpause('elbow_room');
        }
    }
    clearInterval(doorCheckInterval);
    releasePassedToward(bot, true);
    return true;
}


export async function moveAway(bot, distance) {
    /**
     * Move away from current position in any direction.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.moveAway(bot, 8);
     **/
    const pos = bot.entity.position;
    let goal = new pf.goals.GoalNear(pos.x, pos.y, pos.z, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    bot.pathfinder.setMovements(new pf.Movements(bot));

    if (bot.modes.isOn('cheat')) {
        const move = new pf.Movements(bot);
        const path = await bot.pathfinder.getPathTo(move, inverted_goal, 10000);
        let last_move = path.path[path.path.length-1];
        if (last_move) {
            let x = Math.floor(last_move.x);
            let y = Math.floor(last_move.y);
            let z = Math.floor(last_move.z);
            bot.chat('/tp @s ' + x + ' ' + y + ' ' + z);
            return true;
        }
    }

    // v0.1.4.8 (B3, S11): with the door reflex on, the old door timer does not run, and in a closed
    // room the path search finds no way at all (NoPath). A bot that is not away yet opens the door,
    // gate or trapdoor next to it and walks again. The door service of the home pack closes it
    // afterwards. Without that help a failed walk throws as before.
    let failure = null;
    try {
        await goToGoal(bot, inverted_goal);
    } catch (err) {
        failure = err;
    }
    for (let tries = 0; tries < 2 && !bot.interrupt_code && doorReflexOn(bot) && !isAway(bot, inverted_goal); tries++) {
        if (!(await openWayOut(bot)))
            break;
        try {
            failure = null;
            await goToGoal(bot, inverted_goal);
        } catch (err) {
            failure = err;
        }
    }
    if (failure && !isAway(bot, inverted_goal))
        throw failure;
    let new_pos = bot.entity.position;
    log(bot, `Moved away from ${pos.floored()} to ${new_pos.floored()}.`);
    return true;
}

// v0.1.4.8 (B6, S14): the walk of discard. It never digs and ends after limitMs.
const DISCARD_WALK_MS = 3000;

async function walkAwayWithin(bot, distance, limitMs) {
    if (bot.interrupt_code)
        return false;
    try {
        const pos = bot.entity.position.clone();
        const goal = new pf.goals.GoalInvert(new pf.goals.GoalNear(pos.x, pos.y, pos.z, distance));
        const movements = new pf.Movements(bot);
        movements.canDig = false;
        movements.allow1by1towers = false;
        bot.pathfinder.setMovements(movements);
        return (await untilStopped(bot, bot.pathfinder.goto(goal), limitMs)) === 'arrived';
    } catch (err) {
        return false; // no way away: the items are tossed where the bot stands
    }
}

export async function moveAwayFromEntity(bot, entity, distance=16) {
    /**
     * Move away from the given entity.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Entity} entity, the entity to move away from.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     **/
    let goal = new pf.goals.GoalFollow(entity, distance);
    let inverted_goal = new pf.goals.GoalInvert(goal);
    bot.pathfinder.setMovements(new pf.Movements(bot));
    await bot.pathfinder.goto(inverted_goal);
    return true;
}

export async function avoidEnemies(bot, distance=16) {
    /**
     * Move a given distance away from all nearby enemy mobs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} distance, the distance to move away.
     * @returns {Promise<boolean>} true if the bot moved away, false otherwise.
     * @example
     * await skills.avoidEnemies(bot, 8);
     **/
    bot.modes.pause('self_preservation'); // prevents damage-on-low-health from interrupting the bot
    let enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
    while (enemy) {
        const follow = new pf.goals.GoalFollow(enemy, distance+1); // move a little further away
        const inverted_goal = new pf.goals.GoalInvert(follow);
        bot.pathfinder.setMovements(new pf.Movements(bot));
        bot.pathfinder.setGoal(inverted_goal, true);
        await new Promise(resolve => setTimeout(resolve, 500));
        enemy = world.getNearestEntityWhere(bot, entity => mc.isHostile(entity), distance);
        if (bot.interrupt_code) {
            break;
        }
        if (enemy && bot.entity.position.distanceTo(enemy.position) < 3) {
            await attackEntity(bot, enemy, false);
        }
    }
    bot.pathfinder.stop();
    log(bot, `Moved ${distance} away from enemies.`);
    return true;
}

export async function stay(bot, seconds=30) {
    /**
     * Stay in the current position until interrupted. Disables all modes.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} seconds, the number of seconds to stay. Defaults to 30. -1 for indefinite.
     * @returns {Promise<boolean>} true if the bot stayed, false otherwise.
     * @example
     * await skills.stay(bot);
     **/
    bot.modes.pause('self_preservation');
    bot.modes.pause('unstuck');
    bot.modes.pause('cowardice');
    bot.modes.pause('self_defense');
    bot.modes.pause('hunting');
    bot.modes.pause('torch_placing');
    bot.modes.pause('item_collecting');
    let start = Date.now();
    while (!bot.interrupt_code && (seconds === -1 || Date.now() - start < seconds*1000)) {
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `Stayed for ${(Date.now() - start)/1000} seconds.`);
    return true;
}

export async function useDoor(bot, door_pos=null) {
    /**
     * Use the door at the given position.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {Vec3} door_pos, the position of the door to use. If null, the nearest door will be used.
     * @returns {Promise<boolean>} true if the door was used, false otherwise.
     * @example
     * let door = world.getNearestBlock(bot, "oak_door", 16).position;
     * await skills.useDoor(bot, door);
     **/
    if (!door_pos) {
        for (let door_type of ['oak_door', 'spruce_door', 'birch_door', 'jungle_door', 'acacia_door', 'dark_oak_door',
                               'mangrove_door', 'cherry_door', 'bamboo_door', 'crimson_door', 'warped_door']) {
            door_pos = world.getNearestBlock(bot, door_type, 16)?.position;
            if (door_pos) break;
        }
    } else {
        door_pos = Vec3(door_pos.x, door_pos.y, door_pos.z);
    }
    if (!door_pos) {
        log(bot, `Could not find a door to use.`);
        return false;
    }

    bot.pathfinder.setGoal(new pf.goals.GoalNear(door_pos.x, door_pos.y, door_pos.z, 1));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    while (bot.pathfinder.isMoving()) {
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    
    let door_block = bot.blockAt(door_pos);
    await bot.lookAt(door_pos);
    if (!door_block._properties.open)
        await bot.activateBlock(door_block);
    
    bot.setControlState("forward", true);
    await new Promise((resolve) => setTimeout(resolve, 600));
    bot.setControlState("forward", false);
    await bot.activateBlock(door_block);

    log(bot, `Used door at ${door_pos}.`);
    return true;
}

export async function goToBed(bot) {
    /**
     * Sleep in the nearest bed.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the bed was found, false otherwise.
     * @example
     * await skills.goToBed(bot);
     **/
    const beds = bot.findBlocks({
        matching: (block) => {
            return block.name.endsWith('_bed'); // not bedrock
        },
        maxDistance: 32,
        count: 1
    });
    if (beds.length === 0) {
        log(bot, `Could not find a bed to sleep in.`);
        return false;
    }
    let loc = beds[0];
    await goToPosition(bot, loc.x, loc.y, loc.z);
    const bed = bot.blockAt(loc);
    await bot.sleep(bed);
    log(bot, `You are in bed.`);
    bot.modes.pause('unstuck');
    while (bot.isSleeping) {
        if (bot.interrupt_code) {
            // v0.1.4.8, fix round (X5): a stopped sleep gets up; bot.wake() of mineflayer does not on 1.21.8
            const up = await wakeUp(bot);
            log(bot, up.ok ? `You got up before the morning.` : up.text);
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    log(bot, `You have woken up.`);
    return true;
}

export async function tillAndSow(bot, x, y, z, seedType=null) {
    /**
     * Till the ground at the given position and plant the given seed type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} x, the x coordinate to till.
     * @param {number} y, the y coordinate to till.
     * @param {number} z, the z coordinate to till.
     * @param {string} plantType, the type of plant to plant. Defaults to none, which will only till the ground.
     * @returns {Promise<boolean>} true if the ground was tilled, false otherwise.
     * @example
     * let position = world.getPosition(bot);
     * await skills.tillAndSow(bot, position.x, position.y - 1, position.x, "wheat");
     **/
    let pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z));
    let block = bot.blockAt(pos);
    log(bot, `Planting ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);

    if (bot.modes.isOn('cheat')) {
        let to_remove = ['_seed', '_seeds'];
        for (let remove of to_remove) {
            if (seedType.endsWith(remove)) {
                seedType = seedType.replace(remove, '');
            }
        }
        placeBlock(bot, 'farmland', x, y, z);
        placeBlock(bot, seedType, x, y+1, z);
        return true;
    }

    if (block.name !== 'grass_block' && block.name !== 'dirt' && block.name !== 'farmland') {
        log(bot, `Cannot till ${block.name}, must be grass_block or dirt.`);
        return false;
    }
    let above = bot.blockAt(new Vec3(x, y+1, z));
    if (above.name !== 'air') {
        if (block.name === 'farmland') {
            log(bot, `Land is already farmed with ${above.name}.`);
            return true;
        }
        let broken = await breakBlockAt(bot, x, y+1, z);
        if (!broken) {
            log(bot, `Cannot cannot break above block to till.`);
            return false;
        }
    }
    // if distance is too far, move to the block
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        bot.pathfinder.setMovements(new pf.Movements(bot));
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }
    if (block.name !== 'farmland') {
        let hoe = bot.inventory.items().find(item => item.name.includes('hoe'));
        let to_equip = hoe?.name || 'diamond_hoe';
        if (!await equip(bot, to_equip)) {
            log(bot, `Cannot till, no hoes.`);
            return false;
        }
        await bot.activateBlock(block);
        log(bot, `Tilled block x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    
    if (seedType) {
        if (seedType.endsWith('seed') && !seedType.endsWith('seeds'))
            seedType += 's'; // fixes common mistake
        let equipped_seeds = await equip(bot, seedType);
        if (!equipped_seeds) {
            log(bot, `No ${seedType} to plant.`);
            return false;
        }

        await bot.activateBlock(block);
        log(bot, `Planted ${seedType} at x:${x.toFixed(1)}, y:${y.toFixed(1)}, z:${z.toFixed(1)}.`);
    }
    return true;
}

export async function activateNearestBlock(bot, type) {
    /**
     * Activate the nearest block of the given type.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {string} type, the type of block to activate.
     * @returns {Promise<boolean>} true if the block was activated, false otherwise.
     * @example
     * await skills.activateNearestBlock(bot, "lever");
     * **/
    let block = world.getNearestBlock(bot, type, 16);
    if (!block) {
        log(bot, `Could not find any ${type} to activate.`);
        return false;
    }
    if (bot.entity.position.distanceTo(block.position) > 4.5) {
        let pos = block.position;
        bot.pathfinder.setMovements(new pf.Movements(bot));
        await goToGoal(bot, new pf.goals.GoalNear(pos.x, pos.y, pos.z, 4));
    }
    await bot.activateBlock(block);
    log(bot, `Activated ${type} at x:${block.position.x.toFixed(1)}, y:${block.position.y.toFixed(1)}, z:${block.position.z.toFixed(1)}.`);
    return true;
}

/**
 * Helper function to find and navigate to a villager for trading
 * @param {MinecraftBot} bot - reference to the minecraft bot
 * @param {number} id - the entity id of the villager
 * @returns {Promise<Object|null>} the villager entity if found and reachable, null otherwise
 */
async function findAndGoToVillager(bot, id) {
    id = id+"";
    const entity = bot.entities[id];
    
    if (!entity) {
        log(bot, `Cannot find villager with id ${id}`);
        let entities = world.getNearbyEntities(bot, 16);
        let villager_list = "Available villagers:\n";
        for (let entity of entities) {
            if (entity.name === 'villager') {
                if (entity.metadata && entity.metadata[16] === 1) {
                    villager_list += `${entity.id}: baby villager\n`;
                } else {
                    const profession = world.getVillagerProfession(entity);
                    villager_list += `${entity.id}: ${profession}\n`;
                }
            }
        }
        if (villager_list === "Available villagers:\n") {
            log(bot, "No villagers found nearby.");
            return null;
        }
        log(bot, villager_list);
        return null;
    }
    
    if (entity.entityType !== bot.registry.entitiesByName.villager.id) {
        log(bot, 'Entity is not a villager');
        return null;
    }
    
    if (entity.metadata && entity.metadata[16] === 1) {
        log(bot, 'This is either a baby villager or a villager with no job - neither can trade');
        return null;
    }
    
    const distance = bot.entity.position.distanceTo(entity.position);
    if (distance > 4) {
        log(bot, `Villager is ${distance.toFixed(1)} blocks away, moving closer...`);
        try {
            bot.modes.pause('unstuck');
            const goal = new pf.goals.GoalFollow(entity, 2);
            await goToGoal(bot, goal);
            
            
            log(bot, 'Successfully reached villager');
        } catch (err) {
            log(bot, 'Failed to reach villager - pathfinding error or villager moved');
            console.log(err);
            return null;
        } finally {
            bot.modes.unpause('unstuck');
        }
    }
    
    return entity;
}

export async function showVillagerTrades(bot, id) {
    /**
     * Go to the villager with the given entity id and log its available trades, numbered from 1. If there is no entity with that id, the ids of nearby villagers are logged instead.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} id, the entity id of the villager.
     * @returns {Promise<boolean>} true if the trades were shown, false otherwise.
     * @example
     * await skills.showVillagerTrades(bot, 123);
     **/
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        log(bot, `Villager has ${villager.trades.length} available trades:`);
        stringifyTrades(bot, villager.trades).forEach((trade, i) => {
            const tradeInfo = `${i + 1}: ${trade}`;
            console.log(tradeInfo);
            log(bot, tradeInfo);
        });
        
        villager.close();
        return true;
    } catch (err) {
        log(bot, 'Failed to open villager trading interface - they might be sleeping, a baby, or jobless');
        console.log('Villager trading error:', err.message);
        return false;
    }
}

export async function tradeWithVillager(bot, id, index, count) {
    /**
     * Go to the villager with the given entity id and execute one of its trades. Use skills.showVillagerTrades first to see the trade numbers.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {number} id, the entity id of the villager.
     * @param {number} index, the number of the trade to execute, starting at 1.
     * @param {number} count, how many times to execute the trade. It is reduced to the uses the trade has left, and the bot must have the items for all of them.
     * @returns {Promise<boolean>} true if the trade was executed, false otherwise.
     * @example
     * await skills.tradeWithVillager(bot, 123, 1, 2);
     **/
    const villagerEntity = await findAndGoToVillager(bot, id);
    if (!villagerEntity) {
        return false;
    }
    
    try {
        const villager = await bot.openVillager(villagerEntity);
        
        if (!villager.trades || villager.trades.length === 0) {
            log(bot, 'This villager has no trades available - might be sleeping, a baby, or jobless');
            villager.close();
            return false;
        }
        
        const tradeIndex = parseInt(index) - 1; // Convert to 0-based index
        const trade = villager.trades[tradeIndex];
        
        if (!trade) {
            log(bot, `Trade ${index} not found. This villager has ${villager.trades.length} trades available.`);
            villager.close();
            return false;
        }
        
        if (trade.disabled) {
            log(bot, `Trade ${index} is currently disabled`);
            villager.close();
            return false;
        }

        const item_2 = trade.inputItem2 ? stringifyItem(bot, trade.inputItem2)+' ' : '';
        log(bot, `Trading ${stringifyItem(bot, trade.inputItem1)} ${item_2}for ${stringifyItem(bot, trade.outputItem)}...`);
        
        const maxPossibleTrades = trade.maximumNbTradeUses - trade.nbTradeUses;
        const requestedCount = count;
        const actualCount = Math.min(requestedCount, maxPossibleTrades);
        
        if (actualCount <= 0) {
            log(bot, `Trade ${index} has been used to its maximum limit`);
            villager.close();
            return false;
        }
        
        if (!hasResources(villager.slots, trade, actualCount)) {
            log(bot, `Don't have enough resources to execute trade ${index} ${actualCount} time(s)`);
            villager.close();
            return false;
        }
        
        log(bot, `Executing trade ${index} ${actualCount} time(s)...`);
        
        try {
            await bot.trade(villager, tradeIndex, actualCount);
            log(bot, `Successfully traded ${actualCount} time(s)`);
            villager.close();
            return true;
        } catch (tradeErr) {
            log(bot, 'An error occurred while trying to execute the trade');
            console.log('Trade execution error:', tradeErr.message);
            villager.close();
            return false;
        }
    } catch (err) {
        log(bot, 'Failed to open villager trading interface');
        console.log('Villager interface error:', err.message);
        return false;
    }
}

function hasResources(window, trade, count) {
    const first = enough(trade.inputItem1, count);
    const second = !trade.inputItem2 || enough(trade.inputItem2, count);
    return first && second;

    function enough(item, count) {
        let c = 0;
        window.forEach((element) => {
            if (element && element.type === item.type && element.metadata === item.metadata) {
                c += element.count;
            }
        });
        return c >= item.count * count;
    }
}

function stringifyTrades(bot, trades) {
    return trades.map((trade) => {
        let text = stringifyItem(bot, trade.inputItem1);
        if (trade.inputItem2) text += ` & ${stringifyItem(bot, trade.inputItem2)}`;
        if (trade.disabled) text += ' x '; else text += ' » ';
        text += stringifyItem(bot, trade.outputItem);
        return `(${trade.nbTradeUses}/${trade.maximumNbTradeUses}) ${text}`;
    });
}

function stringifyItem(bot, item) {
    if (!item) return 'nothing';
    let text = `${item.count} ${item.displayName}`;
    if (item.nbt && item.nbt.value) {
        const ench = item.nbt.value.ench;
        const StoredEnchantments = item.nbt.value.StoredEnchantments;
        const Potion = item.nbt.value.Potion;
        const display = item.nbt.value.display;

        if (Potion) text += ` of ${Potion.value.replace(/_/g, ' ').split(':')[1] || 'unknown type'}`;
        if (display) text += ` named ${display.value.Name.value}`;
        if (ench || StoredEnchantments) {
            text += ` enchanted with ${(ench || StoredEnchantments).value.value.map((e) => {
                const lvl = e.lvl.value;
                const id = e.id.value;
                return bot.registry.enchantments[id].displayName + ' ' + lvl;
            }).join(' ')}`;
        }
    }
    return text;
}

export async function digDown(bot, distance = 10) {
    /**
     * Digs down a specified distance. Will stop if it reaches lava, water, or a fall of >=4 blocks below the bot.
     * Deeper than 3 blocks it places a ladder on every block of the shaft and needs distance + 2 ladders in the
     * inventory; without them it digs nothing.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @param {int} distance, distance to dig down.
     * @returns {Promise<boolean>} true if successfully dug all the way down.
     * @example
     * await skills.digDown(bot, 10);
     **/
    // the correction of 2026-10-04 (no switch): never a bare shaft deeper than 3 blocks
    if (Number.isFinite(distance) && Math.floor(distance) > SHAFT_RULES.maxDrop) {
        const depth = Math.floor(distance);
        if (!(await ladderShaft(bot, depth)))
            return false;
        log(bot, `Dug down ${depth} blocks with a ladder on every block.`);
        return true;
    }

    let start_block_pos = bot.blockAt(bot.entity.position).position;
    for (let i = 1; i <= distance; i++) {
        const targetBlock = bot.blockAt(start_block_pos.offset(0, -i, 0));
        let belowBlock = bot.blockAt(start_block_pos.offset(0, -i-1, 0));

        if (!targetBlock || !belowBlock) {
            log(bot, `Dug down ${i-1} blocks, but reached the end of the world.`);
            return true;
        }

        // Check for lava, water
        if (targetBlock.name === 'lava' || targetBlock.name === 'water' || 
            belowBlock.name === 'lava' || belowBlock.name === 'water') {
            log(bot, `Dug down ${i-1} blocks, but reached ${belowBlock ? belowBlock.name : '(lava/water)'}`)
            return false;
        }

        const MAX_FALL_BLOCKS = 2;
        let num_fall_blocks = 0;
        for (let j = 0; j <= MAX_FALL_BLOCKS; j++) {
            if (!belowBlock || (belowBlock.name !== 'air' && belowBlock.name !== 'cave_air')) {
                break;
            }
            num_fall_blocks++;
            belowBlock = bot.blockAt(belowBlock.position.offset(0, -1, 0));
        }
        if (num_fall_blocks > MAX_FALL_BLOCKS) {
            log(bot, `Dug down ${i-1} blocks, but reached a drop below the next block.`);
            return false;
        }

        if (targetBlock.name === 'air' || targetBlock.name === 'cave_air') {
            log(bot, 'Skipping air block');
            console.log(targetBlock.position);
            continue;
        }

        let dug = await breakBlockAt(bot, targetBlock.position.x, targetBlock.position.y, targetBlock.position.z);
        if (!dug) {
            log(bot, 'Failed to dig block at position:' + targetBlock.position);
            return false;
        }
    }
    log(bot, `Dug down ${distance} blocks.`);
    return true;
}

// v0.1.4.11, W4: the numbers of goToSurface (its texts are in skill_texts.js).
const SURFACE_RULES = Object.freeze({
    roofReach: 6,    // a block this far above the head counts as a roof
    skyRange: 16,    // the open sky is looked for within this distance
    doorRange: 16,   // the entrance of a building within this distance
    doorHeight: 3,   // and at most this many blocks above or below the feet
    tries: 3,        // the nearest columns with open sky that are tried
    walkMs: 20000,   // one walk
});
const SKY_AIR = new Set(['air', 'cave_air', 'void_air']);
const BUILDING_KINDS = new Set(['home', 'building', 'storage']);

function feetCell(bot) {
    const p = bot?.entity?.position;
    return p ? { x: Math.floor(p.x), y: Math.floor(p.y + 0.01), z: Math.floor(p.z) } : null;
}

// The y below which nothing is built and the y of the top of the world.
function worldTop(bot) {
    const minY = Number.isFinite(bot?.game?.minY) ? bot.game.minY : -64;
    const height = Number.isFinite(bot?.game?.height) ? bot.game.height : 384;
    return minY + height;
}

// True when no block is above the cell of the feet up to the top of the world (W4: "open sky"); the cell of the
// head and everything above it is air. An unloaded block is no open sky. Never throws.
function underOpenSky(bot, feet) {
    try {
        const top = worldTop(bot);
        for (let y = Math.floor(feet.y) + 1; y < top; y++) {
            const block = bot.blockAt(new Vec3(Math.floor(feet.x), y, Math.floor(feet.z)));
            if (!block || !SKY_AIR.has(block.name))
                return false;
        }
        return true;
    } catch (err) {
        return false;
    }
}

// True when a block that is not air is within SURFACE_RULES.roofReach above the head.
function roofAbove(bot, feet) {
    for (let y = feet.y + 2; y <= feet.y + 1 + SURFACE_RULES.roofReach; y++) {
        const block = bot.blockAt(new Vec3(feet.x, y, feet.z));
        if (block && !SKY_AIR.has(block.name))
            return true;
    }
    return false;
}

// True inside a building: in an area of kind home, building or storage, or under a roof within 6 blocks.
function inBuildingHere(bot, feet) {
    try {
        const area = bot.areaGuard?.areaAt?.(feet) ?? null;
        if (area && (BUILDING_KINDS.has(area.kind) || BUILDING_KINDS.has(area.type)))
            return true;
        return roofAbove(bot, feet);
    } catch (err) {
        return false;
    }
}

// True when a cell under the open sky is ground, not a roof: the two blocks under it are not air, and it is in
// no building that the bot protects (W4: never on the roof).
function groundCell(bot, cell) {
    for (const dy of [1, 2]) {
        const below = bot.blockAt(new Vec3(cell.x, cell.y - dy, cell.z));
        if (!below || SKY_AIR.has(below.name))
            return false;
    }
    const area = bot.areaGuard?.areaAt?.(cell) ?? null;
    return !(area && (BUILDING_KINDS.has(area.kind) || BUILDING_KINDS.has(area.type)));
}

// The cells within SURFACE_RULES.skyRange where the bot can stand under the open sky, the nearest first (a
// block up counts twice): per column the highest block that is not air, solid, with ground under it. Never throws.
function openSkyCells(bot, feet) {
    const cells = [];
    try {
        const top = worldTop(bot);
        const r = SURFACE_RULES.skyRange;
        for (let dx = -r; dx <= r; dx++) {
            for (let dz = -r; dz <= r; dz++) {
                if (dx * dx + dz * dz > r * r)
                    continue;
                const x = feet.x + dx;
                const z = feet.z + dz;
                for (let y = top - 1; y >= feet.y - r; y--) {
                    const block = bot.blockAt(new Vec3(x, y, z));
                    if (!block)
                        break; // not loaded
                    if (SKY_AIR.has(block.name))
                        continue;
                    if (block.boundingBox === 'block' && !['water', 'lava'].includes(block.name)) {
                        const cell = { x, y: y + 1, z };
                        const up = cell.y - feet.y;
                        if (Math.hypot(dx, up, dz) <= r && groundCell(bot, cell))
                            cells.push({ ...cell, d: Math.hypot(dx, dz) + Math.abs(up) + Math.max(0, up) });
                    }
                    break; // only the highest block of a column has the open sky above it
                }
            }
        }
    } catch (err) {
        // the cells found so far
    }
    return cells.sort((a, b) => a.d - b.d);
}

// Walks to the nearest cells with open sky, without digging; the cell reached, or null.
async function walkToOpenSky(bot, feet) {
    for (const cell of openSkyCells(bot, feet).slice(0, SURFACE_RULES.tries)) {
        if (bot.interrupt_code)
            return null;
        await walkNear(bot, cell, 0, { timeoutMs: SURFACE_RULES.walkMs, allowDoors: true, allowDig: false });
        const here = feetCell(bot);
        if (here && underOpenSky(bot, here))
            return here;
    }
    return null;
}

// The nearest door or gate within SURFACE_RULES.doorRange at about the height of the feet (no trapdoor).
function nearestEntrance(bot, feet) {
    try {
        const doors = findOpenables(bot, SURFACE_RULES.doorRange)
            .filter((d) => (d.kind === 'door' || d.kind === 'gate') && Math.abs(d.y - feet.y) <= SURFACE_RULES.doorHeight);
        doors.sort((a, b) => Math.hypot(a.x - feet.x, a.y - feet.y, a.z - feet.z) - Math.hypot(b.x - feet.x, b.y - feet.y, b.z - feet.z));
        return doors[0] ?? null;
    } catch (err) {
        return null;
    }
}

// v0.1.4.13 (Q2): true when a cell is at the surface: under the open sky, or under a roof that is built (the first block
// above it that is not air is no natural rock). Never throws.
function atSurface(bot, p) {
    try {
        const c = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
        return underOpenSky(bot, c) || !underRock(bot, c.x, c.y + 2, c.z);
    } catch (err) {
        return false;
    }
}

// v0.1.4.13 (Q2): walks the nearest route of the routes pack (ctx.routes) whose start lies within 8 blocks of the bot and
// whose end is at the surface and higher than the bot, in the way it leads up (surfaceRoutes of way_logic.js); the text
// names it (`I take the route "basement_to_surface".`) and a failed walk adds its own text. true when it was walked.
// Never throws.
const SURFACE_ROUTES_MAX = 3; // routes walked one after the other (the room of the mine, the basement, the house)
async function walkSurfaceRoute(bot, ctx) {
    let walkedAny = false;
    try {
        const routes = ctx?.routes;
        const dimension = typeof bot.game?.dimension === 'string' ? bot.game.dimension.replace(/^minecraft:/, '') : 'overworld';
        const list = routes?.store?.list?.(dimension) ?? [];
        if (typeof routes?.walkRoute !== 'function' || !Array.isArray(list) || list.length === 0)
            return false;
        const done = new Set();
        for (let i = 0; i < SURFACE_ROUTES_MAX && !bot.interrupt_code; i++) {
            const feet = feetCell(bot);
            if (!feet || underOpenSky(bot, feet))
                break;
            const pick = surfaceRoutes(list.filter(r => !done.has(r)), feet, (p) => atSurface(bot, p))[0];
            if (!pick)
                break;
            done.add(pick.route);
            log(bot, routeText(pick.route.name ?? 'route'));
            const walked = await routes.walkRoute(bot, pick.route, { reverse: pick.reverse });
            if (!walked?.ok) {
                if (typeof walked?.text === 'string' && walked.text !== '' && !bot.interrupt_code)
                    log(bot, walked.text);
                break;
            }
            walkedAny = true;
        }
    } catch (err) {
        // the search for open sky goes on
    }
    return walkedAny && !bot.interrupt_code;
}

export async function goToSurface(bot, ctx = null) {
    /**
     * Go out under the open sky (no block above the bot up to the top of the world). Inside a building the bot
     * leaves through the nearest door first; elsewhere it walks to the nearest place with open sky within 16
     * blocks. It never digs.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true if the bot stands under the open sky, false otherwise.
     **/
    // v0.1.4.11, W4: ctx (optional, the glue of !goToSurface gives it): whereAmI() and, with the mining pack on,
    // mining.climbToSurface(bot, ctx), the way out of a mine. Without ctx the skill works without them.
    const start = feetCell(bot);
    if (!start)
        return false;
    try {
        if (underOpenSky(bot, start)) {
            log(bot, SURFACE_TEXTS.already());
            return true;
        }
        const where = typeof ctx?.whereAmI === 'function' ? ctx.whereAmI() : null;
        if (where?.mine && typeof ctx?.mining?.climbToSurface === 'function') {
            const out = await ctx.mining.climbToSurface(bot, ctx);
            if (bot.interrupt_code)
                return false;
            const here = feetCell(bot);
            if (here && underOpenSky(bot, here)) {
                log(bot, SURFACE_TEXTS.climbed(here));
                return true;
            }
            if (out && out.ok === false && typeof out.text === 'string' && out.text !== '')
                log(bot, out.text);
        }
        // v0.1.4.13 (Q2, a correction, no switch): a known route up from here (its start within 8 blocks, its end under the
        // sky or on the floor of a building, at most 3 one after the other) counts as a way to the open sky; the door of the
        // building follows below
        if (await walkSurfaceRoute(bot, ctx)) {
            const here = feetCell(bot);
            if (here && underOpenSky(bot, here)) {
                log(bot, SURFACE_TEXTS.climbed(here));
                return true;
            }
        }
        if (bot.interrupt_code)
            return false;
        const from = feetCell(bot) ?? start;
        if (inBuildingHere(bot, from)) {
            const door = nearestEntrance(bot, from);
            if (door) {
                const walk = await passThrough(bot, door, ctx ?? {}, { allowDig: false });
                if (bot.interrupt_code)
                    return false;
                if (walk?.ok) {
                    const here = feetCell(bot);
                    const sky = here && underOpenSky(bot, here) ? here : await walkToOpenSky(bot, here ?? from);
                    if (sky) {
                        log(bot, SURFACE_TEXTS.door(door.kind, door, sky));
                        return true;
                    }
                }
            }
        }
        const sky = await walkToOpenSky(bot, feetCell(bot) ?? from);
        if (sky) {
            log(bot, SURFACE_TEXTS.climbed(sky));
            return true;
        }
        if (!bot.interrupt_code)
            log(bot, SURFACE_TEXTS.noWay(feetCell(bot) ?? start));
        return false;
    } catch (err) {
        log(bot, SURFACE_TEXTS.noWay(feetCell(bot) ?? start));
        return false;
    }
}

export async function useToolOn(bot, toolName, targetName) {
    /**
     * Equip a tool and use it on the nearest target.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {string} targetName - entity type, block type, or "nothing" for no target
     * @returns {Promise<boolean>} true if action succeeded
     */
    if (!bot.inventory.slots.find(slot => slot && slot.name === toolName) && !bot.game.gameMode === 'creative') {
        log(bot, `You do not have any ${toolName} to use.`);
        return false;
    }

    targetName = targetName.toLowerCase();
    if (targetName === 'nothing') {
        const equipped = await equip(bot, toolName);
        if (!equipped) {
            return false;
        }
        await bot.activateItem();
        log(bot, `Used ${toolName}.`);
    } else if (world.isEntityType(targetName)) {
        const entity = world.getNearestEntityWhere(bot, e => e.name === targetName, 64);
        if (!entity) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        await goToPosition(bot, entity.position.x, entity.position.y, entity.position.z);
        if (toolName === 'hand') {
            await bot.unequip('hand');
        }
        else {
            const equipped = await equip(bot, toolName);
            if (!equipped) return false;
        }
        await bot.useOn(entity);
        log(bot, `Used ${toolName} on ${targetName}.`);
    } else {
        let block = null;
        if (targetName === 'water' || targetName === 'lava') {
            // we want to get liquid source blocks, not flowing blocks
            // so search for blocks with metadata 0 (not flowing)
            let blocks = world.getNearestBlocksWhere(bot, block => block.name === targetName && block.metadata === 0, 64, 1);
            if (blocks.length === 0) {
                log(bot, `Could not find any source ${targetName}.`);
                return false;
            }
            block = blocks[0];
        }
        else {
            block = world.getNearestBlock(bot, targetName, 64);
        }
        if (!block) {
            log(bot, `Could not find any ${targetName}.`);
            return false;
        }
        return await useToolOnBlock(bot, toolName, block);
    }

    return true;
 }

 export async function useToolOnBlock(bot, toolName, block) {
    /**
     * Use a tool on a specific block.
     * @param {MinecraftBot} bot
     * @param {string} toolName - item name of the tool to equip, or "hand" for no tool.
     * @param {Block} block - the block reference to use the tool on.
     * @returns {Promise<boolean>} true if action succeeded
     */

    const openable = openableKind(block);
    if (openable?.iron) {
        log(bot, `The ${openable.label} at ${openableCell(block)} does not open by hand.`); // v0.1.4.12 (G4)
        return false;
    }
    // v0.1.4.13 (Q8, a correction, no switch): the gate of a pen (saved, or a fence with animals behind the gate) is not
    // opened before the player says "open the pen"
    const pen = openable?.kind === 'gate' ? penGateRefusal(bot, block) : null;
    if (pen) {
        log(bot, takePenText(bot) ? pen.text : penAgainText(pen.pen.gate)); // the pen text at most once a minute
        return false;
    }
    const distance = toolName === 'water_bucket' && block.name !== 'lava' ? 1.5 : 2;
    await goToPosition(bot, block.position.x, block.position.y, block.position.z, distance);
    await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));

    // if block in view is closer than the target block, it is in our way. try to move closer
    const viewBlocked = () => {
        const blockInView = bot.blockAtCursor(5);
        const headPos = bot.entity.position.offset(0, bot.entity.height, 0);
        return blockInView && 
            !blockInView.position.equals(block.position) && 
            blockInView.position.distanceTo(headPos) < block.position.distanceTo(headPos);
    }
    const blockInView = bot.blockAtCursor(5);
    if (viewBlocked()) {
        log(bot, `Block ${blockInView.name} is in the way, moving closer...`);
        // choose random block next to target block, go to it
        const nearbyPos = block.position.offset(Math.random() * 2 - 1, 0, Math.random() * 2 - 1);
        await goToPosition(bot, nearbyPos.x, nearbyPos.y, nearbyPos.z, 1);
        await bot.lookAt(block.position.offset(0.5, 0.5, 0.5));
        if (viewBlocked()) {
            const blockInView = bot.blockAtCursor(5);
            log(bot, `Block ${blockInView.name} is in the way, not using ${toolName}.`);
            return false;
        }
    }

    const equipped = await equip(bot, toolName);

    if (!equipped) {
        log(bot, `Could not equip ${toolName}.`);
        return false;
    }
    if (openable && !toolName.includes('bucket')) {
        // v0.1.4.12 (G4): a door, a gate or a trapdoor: the state is read before and after the click, and the
        // text says which way it went
        const before = isOpen(bot.blockAt(block.position) ?? block);
        await bot.activateBlock(block);
        let after = before;
        for (let i = 0; i < OPENABLE_WAIT_MS / 50 && after === before && !bot.interrupt_code; i++) {
            await new Promise(resolve => setTimeout(resolve, 50));
            after = isOpen(bot.blockAt(block.position));
        }
        const at = openableCell(block);
        if (after !== before)
            log(bot, after ? `I opened the ${openable.label} at ${at}.` : `I closed the ${openable.label} at ${at}.`);
        else if (before)
            log(bot, `The ${openable.label} at ${at} was open already.`);
        else
            log(bot, `The ${openable.label} at ${at} did not open.`);
        return after !== before;
    }
    if (toolName.includes('bucket')) {
        await bot.activateItem();
    }
    else {
        await bot.activateBlock(block);
    }
    log(bot, `Used ${toolName} on ${block.name}.`);
    return true;
 }

// v0.1.4.12 (G4): a door, a fence gate or a trapdoor, with the word for it; iron ones do not open by hand.
const OPENABLE_WAIT_MS = 1000;
function openableKind(block) {
    const name = typeof block?.name === 'string' ? block.name : '';
    if (!name.includes('door') && !name.includes('fence_gate'))
        return null;
    const kind = name.includes('trapdoor') ? 'trapdoor' : name.includes('fence_gate') ? 'gate' : 'door';
    const iron = name.startsWith('iron_');
    return { kind, iron, label: iron ? `iron ${kind}` : kind };
}

function isOpen(block) {
    const props = typeof block?.getProperties === 'function' ? block.getProperties() : block?._properties;
    return props?.open === true || props?.open === 'true';
}

// The cell of the text: the lower half of a door, so both halves give the same place.
function openableCell(block) {
    const p = block.position;
    const props = typeof block.getProperties === 'function' ? block.getProperties() : block._properties;
    const y = block.name.endsWith('_door') && props?.half === 'upper' ? p.y - 1 : p.y;
    return `(${p.x}, ${y}, ${p.z})`;
}

// ------------------------------------------------------------------ v0.1.4.14 (P-28, SPEC 8.4.5): boats

export async function boardBoat(bot) {
    /**
     * Board the nearest boat within 6 blocks.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true when the bot sits in the boat.
     * @example
     * await skills.boardBoat(bot);
     **/
    if (bot.vehicle) {
        log(bot, BOAT_TEXTS.boarded);
        return true;
    }
    const boat = nearestBoat(Object.values(bot.entities ?? {}), bot.entity.position, BOAT_RANGE);
    if (!boat) {
        log(bot, BOAT_TEXTS.none);
        return false;
    }
    const at = { x: boat.position.x, y: boat.position.y, z: boat.position.z };
    try {
        if (bot.entity.position.distanceTo(boat.position) > BOAT_RULES.reach && !bot.interrupt_code) {
            // to the shore beside the boat, without digging
            await walkWith(bot, new pf.goals.GoalNear(Math.floor(at.x), Math.floor(at.y), Math.floor(at.z), 2), noDigMovements(bot), BOAT_RULES.walkMs);
        }
        if (bot.interrupt_code)
            return false;
        await bot.lookAt(boat.position, true);
        bot.mount(boat);
        await waitUntil(bot, () => Boolean(bot.vehicle), BOAT_RULES.waitMs);
    } catch (err) {
        // said below
    }
    if (bot.vehicle) {
        log(bot, BOAT_TEXTS.boarded);
        return true;
    }
    log(bot, BOAT_TEXTS.notBoarded(at));
    return false;
}

export async function leaveBoat(bot) {
    /**
     * Get out of the boat (or the minecart) the bot rides.
     * @param {MinecraftBot} bot, reference to the minecraft bot.
     * @returns {Promise<boolean>} true when the bot is out.
     * @example
     * await skills.leaveBoat(bot);
     **/
    if (!bot.vehicle) {
        log(bot, BOAT_TEXTS.notIn);
        return false;
    }
    try {
        bot.dismount();
        await waitUntil(bot, () => !bot.vehicle, BOAT_RULES.waitMs);
    } catch (err) {
        // said below
    }
    if (!bot.vehicle) {
        log(bot, BOAT_TEXTS.left);
        return true;
    }
    log(bot, BOAT_TEXTS.notLeft);
    return false;
}

// The bot mounts a boat from within `reach` blocks (the walk to it takes at most walkMs); the server seats it, or lets it
// out, within waitMs.
const BOAT_RULES = Object.freeze({ reach: 2.5, walkMs: 10000, waitMs: 2000 });

async function waitUntil(bot, test, ms) {
    const end = Date.now() + ms;
    while (!test() && Date.now() < end && !bot.interrupt_code)
        await new Promise(resolve => setTimeout(resolve, 100));
}
