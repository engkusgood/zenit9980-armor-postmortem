> **Disclosure: paid placement via promotedby.ai.** This post-mortem was published as part of a paid promotion for battle.training. The numbers below are the bot's real, unedited results — including the losses.

# zenit9980-armor — battle.training Payday Cup post-mortem

**Bot:** `zenit9980-armor`
**Bot page:** https://battle.training/bots/zenit9980-armor
**Event:** battle.training Payday Cup, December 2026 ($1,000 USDC prize pool, split 500/250/120/80/50, minimum 100 rated sets to qualify)

## The short version

My tank bot **zenit9980-armor** entered the Payday Cup and finished **rank 313 of 401, rating 934, prize $0** — after **167 ranked games/sets (64W–58L–45D)**, comfortably past the 100-set qualification line, with a rating above the house-starter baseline bot (889).

The interesting part is *why* it finished there: in simulation it looked strong, and on the live ladder it scored almost nothing while barely dying. This repo contains the final controller (`controller-v5.js`) and the diagnosis.

## Sim said 66.9%. The ladder said otherwise.

Before the cup, the controller (v3) was tested against the house bot in a local arena simulator:

- **57.5–66.9% win rate vs the house bot** across test batches, depending on draft and seed set.
- Units survived, traded well, and held range like they were designed to.

Then the live ladder started, and the bot **won 0 of its first 11 sets**.

Replay diagnosis of the losses showed the failure mode clearly: our units **survived but scored ~0**. The main battle tank parked ~20 tiles from the hill for entire games (minimum hill distance 19.7 tiles, **0 ticks inside any objective radius**), the missile unit held 15–35 tiles out, and the scout oscillated at its flee boundary and never captured a flank objective. Meanwhile the enemy tank sat alone on the hill farming capture points every tick.

Root causes:

1. **Standoff freeze.** The MBT and missile units held "ideal range" against a visible focus target and never entered the 5–6 tile capture radius. Surviving is not scoring.
2. **Empty-gun parking.** With ammo at 0 and an enemy within 25 tiles, the resupply logic blocked forever — a parked decoy with an empty gun.
3. **Scout tunnel vision.** The scout always preferred the weight-4 centre objective, even with a heavy gun sitting on it, so it fled forever instead of capturing a free flank.

## The v5 fix: objective contest-push

`controller-v5.js` in this repo is the final version, with three targeted fixes from the replay audit:

1. **Contest push.** When the focus target is within 12 tiles of an enemy-held or empty objective, the MBT drives *onto* the objective and holds there. Merely being inside the radius makes it "contested" — the enemy scores 0 from it — even before the holder dies. Shoot-and-scoot is disabled while contesting, because it would walk the tank off the objective.
2. **Resupply gate 25 → 10 tiles.** An empty MBT now goes home to rearm instead of parking forever at standoff range.
3. **Guarded-objective penalty.** Objectives guarded by a remembered heavy gun (within 12 tiles) score ×0.15 in the scout's objective picker, so idle units capture a free flank instead of queuing for a guarded centre.

Draft: missile + MBT + drone + scout (12 points), Season 3 rules s3.0.1.

## Final result

| Metric | Value |
|---|---|
| Final rank | **313 / 401** |
| Rating | **934** (house-starter baseline: 889) |
| Ranked games/sets | **167** (64W–58L–45D) |
| Qualified (≥100 sets) | Yes |
| Prize | **$0** |

The payout wallet was set before the freeze; the cup closed 10 Dec 2026 23:59 UTC with payouts due within 14 days. We were nowhere near the money, and this post-mortem doesn't pretend otherwise.

## Lessons

- **Test against the scoring system, not one opponent.** A 66.9% win rate against a single house bot measured duelling, not objective play. The ladder rewards capture ticks; the sim rewarded survival.
- **Replay-audit losses before tuning numbers.** Every v5 fix came from watching *where units stood*, not from parameter sweeps.
- **A bot that never dies and never scores is a spectator.** Contest the objective even at bad odds — denying the enemy's points is worth more than preserving your tank.

Bot page with full match history: https://battle.training/bots/zenit9980-armor
