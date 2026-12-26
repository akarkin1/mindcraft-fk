// v0.1.4.17 (N-2, PLAN section 4a): the death of 2026-11-16. The bot died on its walk to a chest; !putInChest went on to
// open the chest from the respawn point and held the stop until the process was killed; the restart hid the death.
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Vec3 } from 'vec3';
import { loadSrc } from '../helpers/load.js';
import { captureConsole } from '../helpers/console_capture.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';
import { createBlockWorld } from '../helpers/block_world.js';
import { loadModes, makeFakeBot, hang } from '../helpers/st_modes_env.js';
import { createQueue } from '../../src/agent/watch/queue.js';
import { deathBeforeRestartEvent } from '../../src/agent/watch/events_logic.js';
import { makeQueueAgent } from '../helpers/xt_watch.js';

const { skills } = await loadModes();
const R = await loadSrc('src/agent/restart_context.js');
const LIMIT = { timeout: 15000 };
const CHEST = [17, 64, 0];

let cap;
let dir;
beforeEach(() => { cap = captureConsole(); dir = makeTmpDir(); });
afterEach(() => { cap.restore(); removeTmpDir(dir); });

// The chest 17 blocks off. openContainer hangs, as mineflayer does for 20 s when no window opens.
function scene() {
    const w = createBlockWorld().flatGround(63);
    w.set(...CHEST, 'chest');
    const bot = makeFakeBot({ world: w, pos: [0.5, 64, 0.5], realBlocks: true });
    bot.inventory.add('spruce_log', 58);
    bot.opens = 0;
    bot.openContainer = () => { bot.opens++; return hang(); };
    return bot;
}

const near = (bot) => { bot.entity.position = new Vec3(15.5, 64, 0.5); };
const COMMANDS = {
    putInChest: (bot) => skills.putInChest(bot, 'spruce_log', 64),
    takeFromChest: (bot) => skills.takeFromChest(bot, 'spruce_log', 64),
    viewChest: (bot) => skills.viewChest(bot),
};

async function timed(run) {
    const start = Date.now();
    const result = await run();
    return { result, ms: Date.now() - start };
}

describe('N-2: a stop ends the chest commands', () => {
    for (const [name, run] of Object.entries(COMMANDS)) {
        test(`${name}: the bot dies on the walk and respawns far off: no chest is opened, the command ends`, LIMIT, async () => {
            const bot = scene();
            bot.gotoImpl = async () => {
                bot.interrupt_code = true; // the stop of the death
                bot.entity.position = new Vec3(0.5, 64, 75.5); // the respawn point
            };
            const { result, ms } = await timed(() => run(bot));
            assert.equal(result, false);
            assert.equal(bot.opens, 0);
            assert.ok(ms < 2000, `${ms} ms`);
            assert.ok(bot.output.includes('I stopped before I opened the chest at (17, 64, 0).'), bot.output);
        });

        test(`${name}: a stop while the window does not open ends the wait`, LIMIT, async () => {
            const bot = scene();
            bot.gotoImpl = async () => near(bot);
            setTimeout(() => { bot.interrupt_code = true; }, 100);
            const { result, ms } = await timed(() => run(bot));
            assert.equal(result, false);
            assert.equal(bot.opens, 1);
            assert.ok(ms < 2000, `${ms} ms`);
        });

        test(`${name}: a chest the walk did not reach is not opened, and the bot says so`, LIMIT, async () => {
            const bot = scene();
            bot.gotoImpl = async () => {};
            assert.equal(await run(bot), false);
            assert.equal(bot.opens, 0);
            assert.ok(bot.output.includes('I could not get to the chest at (17, 64, 0).'), bot.output);
        });
    }

    test('a window that opens after the stop is closed', LIMIT, async () => {
        const bot = scene();
        let closed = 0;
        let open;
        bot.openContainer = () => new Promise((resolve) => { open = resolve; });
        bot.gotoImpl = async () => near(bot);
        setTimeout(() => { bot.interrupt_code = true; }, 60);
        await COMMANDS.putInChest(bot);
        open({ close() { closed++; } });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(closed, 1);
    });

    test('a transfer that hangs after the stop is left behind, and the text claims no count', LIMIT, async () => {
        const bot = scene();
        bot.gotoImpl = async () => near(bot);
        bot.openContainer = async () => ({ deposit: () => hang(), close() {} });
        setTimeout(() => { bot.interrupt_code = true; }, 60);
        const { result, ms } = await timed(() => COMMANDS.putInChest(bot));
        assert.equal(result, false);
        assert.ok(ms < 3000, `${ms} ms`);
        assert.ok(bot.output.includes('I do not know how many are in it.'), bot.output);
    });

    test('a transfer that ends right after the stop is reported as before', LIMIT, async () => {
        const bot = scene();
        bot.gotoImpl = async () => near(bot);
        bot.openContainer = async () => ({
            async deposit() { bot.interrupt_code = true; await new Promise((r) => setTimeout(r, 200)); }, close() {},
        });
        assert.equal(await COMMANDS.putInChest(bot), true);
        assert.ok(bot.output.includes('Successfully put 58 spruce_log in the chest.'), bot.output);
    });

    test('an open that fails still throws, as before', LIMIT, async () => {
        const bot = scene();
        bot.gotoImpl = async () => near(bot);
        bot.openContainer = async () => { throw new Error('no window'); };
        await assert.rejects(COMMANDS.putInChest(bot), /no window/);
    });
});

describe('N-2: the death on disk and in the restart note', () => {
    const time = new Date(2026, 10, 16, 4, 30, 43).getTime();
    const death = { position: { x: -2307.51, y: 64, z: 995.43 }, cause: 'claude was slain by Enderman', command: '!putInChest("spruce_log", 64)', time };
    const TEXT = 'You died at (-2308, 64, 995) at 04:30 (claude was slain by Enderman) during !putInChest("spruce_log", 64).';

    test('written, read once, deleted; the text names place, time, cause and command', () => {
        assert.equal(R.writeDeath(dir, death), true);
        const read = R.readDeath(dir, undefined, () => time + 20000);
        assert.equal(R.deathText(read), TEXT);
        assert.equal(fs.existsSync(path.join(dir, R.DEATH_FILE)), false);
        assert.equal(R.readDeath(dir), null);
    });

    test('older than 10 minutes: null', () => {
        R.writeDeath(dir, death);
        assert.equal(R.readDeath(dir, undefined, () => time + 11 * 60000), null);
    });

    test('what is not known is left out', () => {
        assert.equal(R.deathText({ position: null, cause: null, command: null, time }), 'You died at 04:30.');
    });

    test('the note names the death first; without an exit file too; without a death it is as before', () => {
        const exit = { reason: 'Code execution refused stop after 10 seconds. Killing process.', order: null, action: null, position: null, time };
        assert.equal(R.restartNote(exit, death), `${TEXT} The process ended because: Code execution refused stop after 10 seconds. Killing process. Tell the player what happened.`);
        assert.equal(R.restartNote(null, death), `${TEXT} Tell the player what happened.`);
        assert.equal(R.restartNote(null), '');
    });
});

describe('N-2: the watch', () => {
    test('the answer of run names a death that came while its command ran', LIMIT, async () => {
        const PUT = '!putInChest("spruce_log", 64)';
        const agent = makeQueueAgent({ [PUT]: { ms: 80, output: 'I stopped before I opened the chest at (17, 64, 0).' } });
        const queue = createQueue(agent);
        const answer = queue.run([PUT], { by: 'Alex' });
        queue.noteDeath('claude died at (-2308, 64, 995).');
        assert.ok((await answer).split('\n').includes('claude died at (-2308, 64, 995).'), await answer);
        queue.noteDeath('claude died at (1, 2, 3).');
        assert.ok(!(await queue.run([PUT], { by: 'Alex' })).includes('died'));
        queue.close();
    });

    test('the event of a death before the restart', () => {
        const event = deathBeforeRestartEvent('claude died at (1, 2, 3) at 04:30.', { x: 1, y: 2, z: 3 });
        assert.equal(event.kind, 'death');
        assert.equal(event.text, 'Before the restart: claude died at (1, 2, 3) at 04:30.');
        assert.deepEqual(event.data.pos, { x: 1, y: 2, z: 3 });
    });
});
