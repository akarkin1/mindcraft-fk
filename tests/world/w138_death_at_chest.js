// W138 the death on the way to the chest (entry `death_at_chest`; v0.1.4.17 "Stability 2"; PLAN.md section 4 N-2, 4a and 7).
// Finding N-2 (the log of 2026-11-16): an enderman killed the bot on its walk to a chest during `!putInChest`; the command did
// not check the stop after its walk, tried to open the chest from the respawn point, about 75 blocks off, and waited 20 s for a
// window that could not open; after 10 s the stop killed the process (`Code execution refused stop after 10 seconds.`). The
// supervisor inside `run` saw no death and the restart line named none. On v0.1.4.16 the parts A to F end with that kill and G
// has no death; on the release every check passes.
//
// The flat world: a chest, the bot 17 blocks west of it, its respawn point 75 blocks west of the chest, an enderman without AI
// 20 blocks north of the bot. The owner's switches (SUPERVISION_SETTINGS), the modes of his profile. Every part is a process of
// its own, because the old code ends the process. The control never moves the bot after its order: it hits it with the damage of
// the enderman (the game's own death message, `<bot> was slain by Enderman`), and the bot respawns by itself.
//   A, B, C. The supervisor's `run` with `!putInChest("cobblestone", 64)`, `!takeFromChest("bread", 4)`, `!viewChest`; 1.2 s into
//      the walk the bot is killed. The command ends within 2 s of the death, the bot stands at its respawn point, the process
//      lives on 14 s later, the answer of `run` names the death with its place.
//   D, E, F. The same three commands typed by the player, and 1.2 s into the walk typed `!stop`: the command ends within 2 s, the
//      process lives on 14 s later, the chest holds what it held (server).
//   G. The bot is killed during `!putInChest`, and 500 ms later its process ends the way the old one did (cleanKill). The next
//      process of the same bot: its restart note begins with the place, the time, the cause and the command of the death, and
//      the supervisor's first digest lists the death as an event.
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
    scenarioMain, check, note, exitSoon, startAgent, stopRealAgent, runPhase, emitData, env, entityPos, fmt, sleep, command, commands,
    waitFor, placeBot, resetBot, giveItems, orderChannel,
} from './helpers.js';
import { region, prepareRegion, releaseRegion, buildChest, chestItems, dist, hdist } from './world.js';
import { SUPERVISION_SETTINGS, freePort, PLAYER } from './journey.js';
import { Supervisor } from './supervisor.js';

const SELF = fileURLToPath(import.meta.url);
const NAME = 'w_mortal';
const KILLER_TAG = 'w138_enderman';
const WALK_MS = 1200;    // the order runs this long before the death or the stop: the bot is on its way
const END_MS = 2000;     // the command ends within this time after it
const ALIVE_MS = 14000;  // the old code killed the process 10 s after it
const CHEST_ITEMS = { bread: 12 };
const COMMANDS = {
    put: '!putInChest("cobblestone", 64)',
    take: '!takeFromChest("bread", 4)',
    view: '!viewChest',
};

const r = region(48);
const chest = { x: r.ox + 38, y: r.g + 1, z: r.oz };
const start = { x: chest.x - 17, y: r.g + 1, z: r.oz };
const respawn = { x: chest.x - 75, y: r.g + 1, z: r.oz };
const killerAt = { x: start.x, y: r.g + 1, z: r.oz - 20 };

async function begin({ clean = true } = {}) {
    const TOKEN = crypto.randomBytes(16).toString('hex');
    process.env.MC_WATCH_TOKEN = TOKEN; // the environment of the agent, which runs in this process; never printed
    const port = await freePort();
    const s = await startAgent(NAME, SUPERVISION_SETTINGS({ watch_server: true, watch_port: port }));
    const agent = s.agent;
    const sup = new Supervisor({ url: `http://127.0.0.1:${port}/mcp`, token: TOKEN, name: 'Opus' });
    if (clean) {
        await resetBot(NAME);
        await commands([`spawnpoint ${NAME} ${respawn.x} ${respawn.y} ${respawn.z}`, `kill @e[tag=${KILLER_TAG}]`,
            `summon minecraft:enderman ${killerAt.x + 0.5} ${killerAt.y} ${killerAt.z + 0.5} {NoAI:1b,PersistenceRequired:1b,Tags:["${KILLER_TAG}"]}`]);
        await placeBot(agent, start, 270);
        await giveItems(NAME, [['cobblestone', 64]], agent.bot);
        await waitFor(() => !agent.actions.executing, { ms: 10000, every: 100 });
    }
    return { s, agent, sup };
}

// The death by the enderman, as the game does it. Resolves with the bot's place just before it.
async function slay() {
    const at = await entityPos(NAME);
    const out = await command(`damage ${NAME} 1000 minecraft:mob_attack by @e[tag=${KILLER_TAG},limit=1]`);
    note(`the enderman hits the bot at ${fmt(at)}: ${JSON.stringify(out)}`);
    return at;
}

const running = (agent, cmd) => agent.actions.executing && agent.actions.currentActionLabel === `action:${/^!(\w+)/.exec(cmd)[1]}`;

async function onItsWay(agent, cmd) {
    const began = await waitFor(() => running(agent, cmd), { ms: 10000, every: 20 });
    await sleep(WALK_MS);
    const at = await entityPos(NAME);
    const d = dist(at, chest);
    check(began.ok && running(agent, cmd) && d > 6 && d < 17, `precondition: ${cmd} runs and the bot is on its walk to the chest`, `at ${fmt(at)}, ${d.toFixed(1)} blocks from the chest`);
}

async function endsInTime(agent, cmd, t0, what) {
    const ended = await waitFor(() => !running(agent, cmd), { ms: END_MS, every: 20 });
    note(`${cmd}: ${ended.ok ? `ended ${Date.now() - t0} ms after ${what}` : `still runs ${END_MS} ms after ${what}`}`);
    check(ended.ok, `${cmd} ends within 2 s of ${what}`);
}

function deathPhase(cmd) {
    return async () => {
        let agent = null;
        try {
            const j = await begin();
            agent = j.agent;
            const answer = j.sup.run([cmd]);
            await onItsWay(agent, cmd);
            const at = await slay();
            const t0 = Date.now();
            await endsInTime(agent, cmd, t0, 'the death');
            const res = await answer;
            note(`the answer of run after ${res.ms} ms: ${JSON.stringify(res.text.slice(0, 500))}`);
            const said = /died at \((-?\d+), (-?\d+), (-?\d+)\)/.exec(res.text);
            check(res.ok && Boolean(said) && hdist({ x: Number(said[1]), z: Number(said[3]) }, at) <= 5,
                'the answer of `run` names the death with its place', `${JSON.stringify(said?.[0] ?? null)}, killed at ${fmt(at)}`);
            await sleep(Math.max(0, ALIVE_MS - (Date.now() - t0)));
            const now = await entityPos(NAME);
            check(hdist(now, chest) > 50, 'the bot is back at its respawn point, about 75 blocks from the chest', fmt(now));
            check(j.s.killed === null, 'the process lives 14 s after the death', String(j.s.killed));
            check(j.s.realCalls.length === 0, 'no request reached a real model class', JSON.stringify(j.s.realCalls));
        } finally {
            await stopRealAgent(agent);
        }
    };
}

function stopPhase(cmd) {
    return async () => {
        let agent = null, orders = null;
        try {
            const j = await begin();
            agent = j.agent;
            orders = await orderChannel(j.s, { name: PLAYER, at: { x: start.x, y: start.y, z: start.z + 4 } });
            const answer = orders.orderInfo(cmd, 30000);
            await onItsWay(agent, cmd);
            const t0 = Date.now();
            orders.say('!stop');
            await endsInTime(agent, cmd, t0, 'the stop');
            const res = await answer;
            note(`the answer in the chat: ${JSON.stringify(String(res.reply).slice(0, 300))}`);
            await sleep(Math.max(0, ALIVE_MS - (Date.now() - t0)));
            const items = await chestItems(chest);
            check(items.bread === CHEST_ITEMS.bread && !items.cobblestone, 'the chest holds what it held (server)', JSON.stringify(items));
            check(j.s.killed === null, 'the process lives 14 s after the stop', String(j.s.killed));
            check(j.s.realCalls.length === 0, 'no request reached a real model class', JSON.stringify(j.s.realCalls));
        } finally {
            if (orders) await orders.quit();
            await stopRealAgent(agent);
        }
    };
}

await scenarioMain({
    put_death: deathPhase(COMMANDS.put),
    take_death: deathPhase(COMMANDS.take),
    view_death: deathPhase(COMMANDS.view),
    put_stop: stopPhase(COMMANDS.put),
    take_stop: stopPhase(COMMANDS.take),
    view_stop: stopPhase(COMMANDS.view),

    async killed() {
        const j = await begin();
        const answer = j.sup.run([COMMANDS.put]);
        answer.catch(() => {});
        await onItsWay(j.agent, COMMANDS.put);
        emitData('death', await slay());
        await sleep(500);
        j.s.killExpected = true;
        j.agent.cleanKill('Code execution refused stop after 10 seconds. Killing process.');
        await sleep(10000);
        check(false, 'the process ended by cleanKill');
    },
    async back() {
        let agent = null;
        try {
            const j = await begin({ clean: false });
            agent = j.agent;
            const line = await waitFor(() => (j.s.logs ?? []).find((l) => /Before the restart|You died/.test(l)), { ms: 10000, every: 200 });
            const text = String(line.value ?? '');
            emitData('note', text);
            const digest = await j.sup.digest();
            const deaths = digest.events.filter((e) => e.kind === 'death').map((e) => e.text);
            note(`the first digest: ${JSON.stringify(digest.text.slice(0, 600))}`);
            emitData('events', deaths);
            check(j.s.realCalls.length === 0, 'no request reached a real model class', JSON.stringify(j.s.realCalls));
        } finally {
            await stopRealAgent(agent);
        }
    },

    async main() {
        check(env.world === 'flat', 'precondition: the scenario runs in the flat world', env.world);
        await prepareRegion(r);
        try {
            await command('difficulty easy'); // an enderman does not stay in peaceful
            await commands(['gamerule immediate_respawn true', 'time set 6000']);
            const words = { put_death: 'A', take_death: 'B', view_death: 'C', put_stop: 'D', take_stop: 'E', view_stop: 'F' };
            for (const [phase, part] of Object.entries(words)) {
                note(`---- ${part}. ${phase}`);
                await commands([`kill @e[type=minecraft:item,x=${r.ox - r.radius},y=${r.g - 2},z=${r.oz - r.radius},dx=${2 * r.radius},dy=20,dz=${2 * r.radius}]`]);
                await buildChest(chest, CHEST_ITEMS);
                await runPhase(SELF, phase, {}, 80000);
            }
            note('---- G. a process that ends right after the death');
            await buildChest(chest, CHEST_ITEMS);
            const one = await runPhase(SELF, 'killed', {}, 60000, 1);
            const two = await runPhase(SELF, 'back', {}, 60000);
            const at = one.data.death;
            const text = two.data.note ?? '';
            const m = /^You died at \((-?\d+), (-?\d+), (-?\d+)\) at \d\d:\d\d \(w_mortal was slain by Enderman\) during !putInChest\("cobblestone", 64\)\. /.exec(text);
            check(Boolean(m) && hdist({ x: Number(m[1]), z: Number(m[3]) }, at) <= 5, 'G: the restart note begins with the death: the place, the time, the cause and the command', JSON.stringify(text));
            const events = two.data.events ?? [];
            check(events.length === 1 && /^Before the restart: w_mortal died at \(/.test(events[0]) && events[0].includes('was slain by Enderman'),
                'G: the first digest of the supervisor lists the death before the restart as an event', JSON.stringify(events));
        } finally {
            await commands([`kill @e[tag=${KILLER_TAG}]`, 'difficulty peaceful']);
            await releaseRegion(r);
        }
    },
});
exitSoon();
