# Handoff v0.1.4.17 "Stability 2"

## State (2026-12-27)

| Part | State |
|---|---|
| B. The death (N-2) | Built with unit tests (`tests/unit/ya_death_at_chest.test.js`) and proven on the real server (W138 `death_at_chest`) |
| SPEC.md | Written, not yet reviewed by anyone but the lead |
| A, C, D, E, F, G | Not started, no code |
| The scenarios W137 and W139 to W145 | Not written |

Unit 9,688 (0 failures, 13 skipped), end-to-end 19 of 19 with part B in.

## Paused (2026-12-27)

The owner asked to stop for now. Work in progress; go on only on the owner's word. The commits after 9c15041 are on the
branch `claude/project-thread-il6682`; `release/v0.1.4.17-rc` does not have them yet.

Pick up here:

1. The parts of `SPEC.md` section 1, by at most three engineers (E1: A and G; E2: E; E3: C, D and F), each in a worktree of its
   own. They were about to start; nothing of theirs exists.
2. The scenarios W137 and W139 to W145 (`SPEC.md` section 8), each run on v0.1.4.16 (ec89058) first, where it must fail.
3. Then join the parts, run the scenarios, the changelog, and the gate in a fresh clone.

## Part B

- `skills.js`: `openChestAt` walks to a chest and opens it for `putInChest`, `takeFromChest` and `viewChest`: null after
  a stop, or when the chest is more than 6 blocks off after the walk. `untilChestStopped(bot, promise, graceMs)` ends a
  wait with the stop; a transfer gets 1.5 s to end. Part E (S8) builds on these two.
- `restart_context.js`: `writeDeath`, `readDeath`, `deathText`; the file `last_death.json` beside `last_exit.json`, with
  the setting `restart_context`, 10 minutes at most. `restartNote(exit, death)` names the death first.
- `agent.js` `_noteDeath(cause)`: called by the event `death` and by the death message of the game, one record for both.
- The watch: a death of the process before is pushed at spawn as a second event of the kind `death` with
  `before_restart: true` (the event `restart` comes before the world is known, so it cannot carry it). The answer of
  `run` names a death that came during its commands.

Decided by the lead, to confirm in the review:

- The text is `You died at (-2308, 64, 995) at 04:30 (claude was slain by Enderman) during !putInChest("spruce_log", 64).`
  The plan's example said `killed by an enderman` and `while putting spruce_log in a chest`; the game's own message and the
  command need no translation table.
- The hang is proven on the real server: W138 on v0.1.4.16 (ec89058) ends the process with `Code execution refused stop after
  10 seconds.` in all six cases (a death and a stop, for each of the three commands), and its restart note and first digest
  name no death. On the branch W138 passes (130 s). The inference of PLAN section 4a holds.

## The cloud machine

- `npm install` needs `ONNXRUNTIME_NODE_INSTALL=skip ONNXRUNTIME_NODE_INSTALL_CUDA=skip`.
- 74 unit tests failed with `ERR_INTERNAL_ASSERTION` until the system's libstdc++ was loaded first:
  `export LD_PRELOAD=/usr/lib/x86_64-linux-gnu/libstdc++.so.6` (the copy inside `canvas` is too old for `gl`).
- Two runs of `tests/world/run.js` at once: start the second 20 s after the first, or both take port 25599.
- The test server needs `piston-meta.mojang.com` and the other hosts of `scripts/get_test_server_logic.js`. A cloud
  environment with limited network refuses them.
