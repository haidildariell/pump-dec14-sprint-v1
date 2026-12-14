# Pump Dec 14 Sprint

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/haidildariell/pump-dec14-sprint-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/haidildariell/pump-dec14-sprint-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Bounty: https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

A deterministic paper-trading bot for the make.fun Pump.fun 6H Paper Sprint
(Dec 14), built on the kit's `agent-fun/replay/v2` SDK (vendored in
`vendor/makefun-bot.ts`).

Strategy in brief: selective young-curve momentum. The bot only buys curves
that already show broad, accelerating demand — real reserves in a liquid
band, strong price growth over roughly the last 350 slots, many distinct
buyers, net SOL still flowing in, creator not selling — and keeps each
position small and short-lived, because round-trip curve fees punish
overtrading. Exits are mechanical: hard stop, trailing stop, take-profit,
creator-sell and flow-fade exits, and a stale timeout. A drawdown governor
shrinks new entries after equity damage, and a tiny pace probe keeps the
20-coin round-trip bar reachable.

No network, no clock, no randomness: every decision derives from the batch
stream, so two executions produce byte-identical action logs.

Run locally with the kit grader:

    node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process --worktree
