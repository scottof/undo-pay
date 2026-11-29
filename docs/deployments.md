# Deployments

The explorer's contract verifier isn't working yet (see the starter kit README). To check the code, compare the
deployed bytecode against the source at the commit listed below: `forge build` at that commit reproduces it
(solc 0.8.24, Shanghai, optimizer 200 runs).

## QDay Aevum testnet (chain 44005)

Deployed 2026-11-29 with `make deploy-undo-aevum ACCOUNT=aevum-deployer`.
Source commit: [`f9c79b5`](https://github.com/scottof/undo-pay/tree/f9c79b5) (branch `feat/undo-agent-payments`).

| Contract | Address |
|---|---|
| RefundEscrow | [`0x7309a6e569493a7f65dE114eEc6B84533ca6e010`](https://explorer-test.qday.info/address/0x7309a6e569493a7f65dE114eEc6B84533ca6e010) |
| AdvancePool | [`0x212eaf9955E8d816B6D31964e88BFC38AE27ce62`](https://explorer-test.qday.info/address/0x212eaf9955E8d816B6D31964e88BFC38AE27ce62) |
| tUSD8 (QDay) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) |

Settings (immutable unless noted):

| Setting | Value |
|---|---|
| Bond coverage (`coverageBps`) | 2500 (25% of advanced cost) |
| Dispute period (`disputePeriod`) | 900 s (15 min, short for the testnet demo) |
| Advance fee (`feeBps`, owner can change for new advances) | 100 (1%) |
| Pool owner and approved arbiter | `0x394A1f6DCd87ae97F1C907c836CE9a83A59BEF4A` (test deployer wallet) |
| Deploy block | 4444063 |

Deployment transactions:

| Step | Transaction |
|---|---|
| Deploy AdvancePool | [`0x94af24c0…2b28e7`](https://explorer-test.qday.info/tx/0x94af24c018ad707e2c418c3339363413ea89493f017927a5cd9e5e59ac2b28e7) |
| Deploy RefundEscrow | [`0x1cfaba0d…4a4dde`](https://explorer-test.qday.info/tx/0x1cfaba0df6b4bbfa2856b50ecff5fd80730e02ba8fc132a14b66d0f6f16a4dde) |
| Approve arbiter in the pool | [`0x2bdd21db…aa65b4`](https://explorer-test.qday.info/tx/0x2bdd21dbb2119218334cb32c3b58bf81328b4585735f0e133829a418e3aa65b4) |

Checked on chain after deploy: `pool.escrow() == RefundEscrow`, `escrow.pool() == AdvancePool`, both use tUSD8,
the arbiter is approved, and the pool is not paused. Total gas: 3,841,378 at 1 gwei (0.0038 tQDAY).
