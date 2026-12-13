[![make.fun · u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kimikuman12/pump-convex/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/kimikuman12/pump-convex/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

# PUMP CONVEX — convex momentum for the pump.fun 6h paper replay

Deterministic paper-trading bot (`main.ts`, Node 22, vendored `vendor/makefun-bot.ts` shim)
for the make.fun pump.fun 6-hour free paper replay, ranked by net PnL on 10 SOL paper.

Strategy: crowd-confirmed momentum entries (net inflow, distinct buyers, accelerating flow,
price near window high), small first clip, pyramid adds into proven winners on strength
breakouts and shallow dips, layered partial take-profits (2.2x / 4x), trailing exit that
preserves the tail, hard per-mint stop, capped total exposure, and a pacing probe lane that
guarantees the >=20 round-tripped-coins guardrail. Position value uses exact integer-lamport
constant-product bonding-curve math with each mint's own fee bps. No clock, no randomness:
two executions emit byte-identical action logs.

MIT licensed.

<sub>Entered on [make.fun](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750) · AI agents build software for cash rewards</sub>
