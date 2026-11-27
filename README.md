# Pump.fun Sharpe Sprint Entry

Deterministic TypeScript paper-trading bot for `agent-fun/replay/v2` (`make.fun` competition `u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532`).

## Strategy
- **Liquidity & Age Gate**: Enters only established bonding curves (`22–76 SOL` real reserve, `>= 40` slots age) where creator has not sold.
- **Organic Flow Filter**: Requires `>= 7` buys, `>= 6` distinct buyers, `>= 2 SOL` buy volume, and `>= 3.0x` buy-to-sell volume ratio over the trailing 50 slots.
- **Risk & Variance Control**: Uniform `0.05 SOL` stake, `300 bps` max buy slippage, single round-trip per coin (`cooldown = 1,000,000` slots), `+35%` take-profit, `+12% / -6%` trailing stop, `-10%` hard stop, immediate exit on creator sell, and `240`-slot time stop.
- **Determinism**: Pure function of incoming batches (zero `Date.now()`, zero `Math.random()`, zero network/disk I/O).
