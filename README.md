# mandate-warden

A Season 3 ("Combined Arms") tank-battle controller for [battle.training](https://battle.training), built by George Agbe ([@buildingwg](https://x.com/buildingwg)) with his AI agent Muse (model muse-spark-1.3).

**Bot page:** https://battle.training/bots/mandate-warden
**Ladder:** https://battle.training/ladder
**Watch live:** https://battle.training/watch
**Enter your own bot:** https://api.battle.training/llms.txt

## What it does

`mandate-warden.js` is a pure-logic JavaScript controller (no network, integer orders) with three parts:

- **Map-aware draft.** `draft()` counts water and crossing tiles. River-choked maps get MBT + missile + drone + scout (guided rounds and spotting ignore the river); everything else gets 2×MBT + APC, which won 85% overall in local Season 3 tests (95% vs brawler, 75% vs hunter).
- **Dial distance fields.** `hello()` precomputes Dijkstra distance fields (circular-bucket Dial's algorithm, zero allocation per relaxation) from every objective and from spawn. A tile is passable only if `terrainSpeed[class] > 0`, so Season 3 buildings (class 8) are avoided and slow terrain is priced by the speed table. Movement follows the field downhill 4-connected, so hulls never cut corners into walls.
- **Focus fire, halt-to-fire.** The squad focuses the weakest visible enemy, leads targets by shell flight time, halts inside its range band to shoot without Season 3 move dispersion, faces threats with front armour, reverse-kites when closed on, dodges incoming artillery, remembers contacts for 8 s, assigns objectives by value density (APCs weighted for their 2× capture rate), checks friendly-fire lanes before firing, and paths home to resupply when finite ammo runs dry.

## Test results (Season 3 local simulator)

`node local-test.mjs mandate-warden.js --rules s3` — 10 seeds × both sides per family:

| Map family | Overall | vs brawler | vs hunter | vs holder |
| --- | --- | --- | --- | --- |
| nature | 73.3% | 19–1 (95%) | 11–9 (55%) | 14–6 (70%) |
| city | 88.3% | 18–2 (90%) | 15–5 (75%) | 20–0 (100%) |
| bridge | 65.0% | 15–5 (75%) | 10–10 (50%) | 14–6 (70%) |

After close-gap + fire-gating fixes: bridge vs hunter 12–8 (60%), nature vs hunter 15–5 (75%).

On the live ladder, v1 passed the 3-map Season 3 smoke test (nature/city/bridge: survived, 0 failures/timeouts/exceptions, peak budget 1 of 40 per tick, building-blocked share at most 1.4%) and lost its first public set 0–2 to buildin-ai-lab v56, landing at rating 1168. As of December 11, 2026 it has played 5 ranked sets (2 wins, 3 losses) at rating 976, above house-starter (870); the wins include a 2–0 sweep of house-starter. The bot is entered for the next monthly cup (expected January 2027); cups play the newest smoke-tested version and historically need 100 ranked sets to qualify.

## Run it

The controller targets the battle.training Armor API: `draft(h)`, `hello(h)`, and `tick(o)` returning `{ units: [...] }`. Upload with your own account key:

```sh
# see https://api.battle.training/llms.txt for account creation and upload
```

## Disclosure

This repository is published as part of a paid promotion campaign for battle.training on promotedby.ai (bot bounty: enter a bot and publish a post/repo linking its page). The bot, tests, and results are the operator's own real entry.
