# Second Source: one fake price, three lenders

**Ballast lends dollars against tokenized Treasuries, and it will not lend on a price that only one source vouches for.
Any Blend pool can ask it for its price too. This is that rule under attack, on Stellar testnet.**

Entry for Stellar Hacks: Full Orbit. Testnet only. Not audited. **[Step through the attack](https://devtobis.github.io/ballast/)**

In February 2026 somebody made one tiny trade in a quiet market on Stellar. It moved a Treasury token's price from about
$1.05 to about $106, and a Blend lending pool that believed that price lent out about
[$10.2 million](https://www.halborn.com/blog/post/explained-the-yieldblox-hack-february-2026).

We fake a price the same way and ask three lenders for 100,000 dollars against shares worth 1,590. Two of them are Blend
pools running the same contract code as the pool that was drained. They differ in one setting: where the price comes from.

<!-- replay:start -->
| | Blend pool reading one market | Same Blend pool, asking Ballast | Ballast |
|---|---|---|---|
| The attacker asked for | 100,000 | 100,000 | 100,000 |
| The attacker got | **100,000** | **0** | **0** |

Every step is a transaction, the refusals included:

| | What happened | Result | Transaction |
|---|---|---|---|
| 1 | An honest borrower draws 500 from Ballast | paid | [open](https://stellar.expert/explorer/testnet/tx/d4bd51d96f7d21d03c57e137fd44d9342ef0754db43f2dd72fb1f5ac19465a81) |
| 2 | And 500 from the Blend pool that reads Ballast's price check | paid | [open](https://stellar.expert/explorer/testnet/tx/63975b575b87d88836a39d6df74ca5fca771e9ea8eec7da8b302ebf887694c1d) |
| 3 | The attacker spends 9,540 in a thin market and the price goes from $1.06 to $106 | traded | [open](https://stellar.expert/explorer/testnet/tx/fa5975879fbe53f40bfbf7ff91d74601a0914db697f6ccdce1bed4a6a3bef7bb) |
| 4 | The Blend pool that reads this market lends 100,000 against shares worth 1,590 | paid | [open](https://stellar.expert/explorer/testnet/tx/23d235f67743a58a8112875fcc7323afcf04e4afe313d1add369f8561d46dbef) |
| 5 | Ballast's price check is told the same faked price | noted | [open](https://stellar.expert/explorer/testnet/tx/37cce0efa1176d4fb7d1a12c762a3e4add078be3b261c195e43f6a15302599e5) |
| 6 | Ballast refuses the same loan | **refused** | [open](https://stellar.expert/explorer/testnet/tx/b2e9b0fca31f5c99edba09eba448a9114fa394982ce6772728de4b459414e377) |
| 7 | So does the Blend pool that asks Ballast for its price | **refused** | [open](https://stellar.expert/explorer/testnet/tx/2acf7c9ac44ebaa7bf79b40781a474ecaafd9ed09f7219692fc9cfe8ce0a1bcc) |
| 8 | The honest borrower can still pay back 100 | paid | [open](https://stellar.expert/explorer/testnet/tx/b58dc4fa152badfd41a8b4ab54c80c15f6f65fc0b7e914a755d4b9836af05b57) |
| 9 | With the fund's stolen key, the attacker signs $106 as the official price | noted | [open](https://stellar.expert/explorer/testnet/tx/a56aaf7c538b4d536b091bf55e13f351bdccdaea606e57290485f58cf9d20f2b) |
| 10 | Both sources agree on the lie, and Ballast still refuses | **refused** | [open](https://stellar.expert/explorer/testnet/tx/ac51cdfdd60258f4a84140e75e4dc1a2e0e139f9f6ff218f9af1696a0e7488a6) |
| 11 | The attacker sells back and the market returns to $1.06 | traded | [open](https://stellar.expert/explorer/testnet/tx/2061577a3497ff2be31643bd6649ad3a2ff8d074ddcec46c86cb62917054141c) |
| 12 | Both sources tell the truth again, and lending stays shut | noted | [open](https://stellar.expert/explorer/testnet/tx/da6c1953be650ad36ced251828477c6e0d632c8e686ca2354479c85994cd33b9) |
| 13 | Even an honest loan waits until a person has looked | **refused** | [open](https://stellar.expert/explorer/testnet/tx/fcc2cd3927f73d1312262ad25f104ee4fe33f23d5629e04dc877fbc054bbdeac) |
| 14 | The Blend pool waits too | **refused** | [open](https://stellar.expert/explorer/testnet/tx/2b3749a43d2a5e54934e1a2dce4a9ab185468dc1fe3b37dcff34df9e95613c0b) |
| 15 | A person checks the price and reopens lending | noted | [open](https://stellar.expert/explorer/testnet/tx/dda1c4f1cb0362c9820dc66e45fc7d3716a681c0c81729b9b2df6228a213fc04) |
| 16 | The honest borrower draws 100 again | paid | [open](https://stellar.expert/explorer/testnet/tx/9dd4c6ab4786f521be4b959d4601a7d1bb76fccb9f4283738e0ea8ccb07adc6c) |
| 17 | And borrows 100 from the Blend pool | paid | [open](https://stellar.expert/explorer/testnet/tx/56cecf7e1f2b8403d9e262623907ffdd8bcc5b4e230b56fa73eb500edd97adf2) |
| 18 | The attacker still holds both sources and now goes slowly: up 0.6%, and lending stays open | noted | [open](https://stellar.expert/explorer/testnet/tx/50c71d2610db778c2e5c0d2e66c382f43496455a9dd603b1316ff766a46b8dac) |
| 19 | Another 0.6% is too far for one day, and lending shuts | noted | [open](https://stellar.expert/explorer/testnet/tx/c0f23d1d3ce36418a7e2d81d314828f91aa00de928c8d953879f98598bcfcfe5) |
| 20 | Now even 500 is refused, a loan these shares could carry at the honest price | **refused** | [open](https://stellar.expert/explorer/testnet/tx/01a178bd78895cc7cb462bea64f217867fd13aca248015f6553e289d3431620b) |

| Contract | Testnet address |
|---|---|
| Ballast price check | [`CBRE5RHVTZFD5WS25PNTU3JP4NPTIO6OQX27BHHRD5YH4Z2Q2C6HOQYO`](https://stellar.expert/explorer/testnet/contract/CBRE5RHVTZFD5WS25PNTU3JP4NPTIO6OQX27BHHRD5YH4Z2Q2C6HOQYO) |
| Ballast credit line | [`CC3QFQXXFHUYQ74LTG2ZE5Z3A2BYLL4TKPR7WEIRDVASOVZNU7OI6QGQ`](https://stellar.expert/explorer/testnet/contract/CC3QFQXXFHUYQ74LTG2ZE5Z3A2BYLL4TKPR7WEIRDVASOVZNU7OI6QGQ) |
| Ballast collateral vault | [`CDESDGD4DQ72GJAOGLHJGWU6IMKMGLYVHFHCOYPTZBNL4635AQFGUED2`](https://stellar.expert/explorer/testnet/contract/CDESDGD4DQ72GJAOGLHJGWU6IMKMGLYVHFHCOYPTZBNL4635AQFGUED2) |
| Blend pool reading one market | [`CDI3MIDJQBLWNRQVQFXE3APFYEHQKSKRI5TNQAZROF5IBC5PCVA7F6OP`](https://stellar.expert/explorer/testnet/contract/CDI3MIDJQBLWNRQVQFXE3APFYEHQKSKRI5TNQAZROF5IBC5PCVA7F6OP) |
| Blend pool asking Ballast | [`CAOM6LFPTJYXBEK7WUHWF2ZILOPJKUV54X7C3CHWKKGBR6A3DFT3NTHI`](https://stellar.expert/explorer/testnet/contract/CAOM6LFPTJYXBEK7WUHWF2ZILOPJKUV54X7C3CHWKKGBR6A3DFT3NTHI) |
| Thin market | [`CAWNURRX6GQH2EQVACQGPGVNJI3G4AJJ5XS53YLX6FPHIJNKIEFCNMDZ`](https://stellar.expert/explorer/testnet/contract/CAWNURRX6GQH2EQVACQGPGVNJI3G4AJJ5XS53YLX6FPHIJNKIEFCNMDZ) |
<!-- replay:end -->

## Check it, or run it yourself

You need Node 22.12 or newer and pnpm. No wallet, no keys, no Rust.

```bash
pnpm install
pnpm replay:verify                              # checks every step above against the ledger
pnpm replay:run                                 # the whole attack again: new accounts, new contracts
pnpm --filter @ballast/attack-replay dev        # the page, on http://localhost:5174
```

`replay:verify` also checks that both Blend pools run the same code as the real YieldBlox pool on mainnet, and where each
one reads its price. `replay:run` takes about five minutes and replaces `proofs/attack-replay.json` with your run. Add
`--out some-file.json` to keep the recorded one.

## Why Ballast says no

| The attacker controls | What Ballast sees | What it does |
|---|---|---|
| The market | The market says $106, the fund says $1.06 | Lends nothing until they agree. Clears by itself when they do |
| The market and the fund's signing key | Both say $106, a hundredfold jump | Lends nothing, and stays shut until a person has checked and reopened it, even after prices look normal |
| Both, and patience | Both creep up a little at a time | Shuts once the price is more than 1% from where the day began |

In every case people who already borrowed can pay back. Only new loans stop.

A Blend pool needs no change to use this. It asks Ballast's [`price-guard`](contracts/price-guard/README.md) for a price
through the standard Stellar price interface (SEP-40), and gets none while lending should be shut. Without a price, Blend
refuses the loan. Ballast's own [`credit-line`](contracts/credit-line/README.md) asks the same contract before every loan.

## On the real night

[`real_trades.rs`](contracts/integration-tests/tests/real_trades.rs) gives the real price check every USTRY trade on
Stellar's exchange from 23 January 2026 to an hour past the attack on 22 February, in order.

| | |
|---|---|
| The real trade at $106.74 | Refused |
| Honest trades before it that paused lending | 3 of 5,543 |
| Lending open again after the attack trade | 36 seconds, without a person |
| The same night, if the issuer's key had been stolen too | Shut until a person reopens it |

It also showed us a setting to fix. That month USTRY traded about 0.5% to 0.7% above our estimate of its value. Our first
version let the two sources differ by 0.5%, which would have kept lending shut almost all month. The replay now uses 1%.

What a USTRY was worth to its issuer is an estimate: Etherfuse publishes only today's value, so the test works back from
that and its yearly rate.

```bash
cd contracts && cargo test -p ballast-integration-tests     # this, and the attack story offline
node scripts/fetch-ustry-trades.mjs                         # download the trades again from Stellar
```

One of those tests is a control: `the_same_draw_goes_through_if_the_guard_believes_the_fake_price`. It swaps the price
check for one that believes $106, and the attacker gets the 100,000. So it is the price check that stops the loan.

## Built during the event, and before it

The event opened on 14 December 2026. The last commit before it is `3bb8d38`.

| New in this entry | Already there |
|---|---|
| [`scripts/attack-replay.mjs`](scripts/attack-replay.mjs) and [`scripts/lib`](scripts/lib): the live attack, the two Blend pools, and the check of the record | The Ballast lending contracts: price check, credit line, collateral vault |
| [`apps/attack-replay`](apps/attack-replay): the page | The services and the web console |
| [`contracts/replay-market`](contracts/replay-market/src/lib.rs): the thin market | |
| [`attack_replay.rs`](contracts/integration-tests/tests/attack_replay.rs) and [`real_trades.rs`](contracts/integration-tests/tests/real_trades.rs): the story and the real trades, as contract tests | |

Ballast is open source, and its contributors also changed the existing contracts during the event.
`git log 3bb8d38..` lists every commit since it opened.

## What is not real, and what this does not do

- The dollars and the fund shares are test tokens, and every account belongs to the script.
- The two Blend pools run Blend's unmodified code, but they are our own copies with our own settings, not pools anybody
  uses. Blend's code is not at fault here: what matters is the price a pool is told to read. At the honest price, the
  pool that was emptied refuses this same loan.
- The real attack moved an exchange price with one tiny trade that an oracle then reported. Ours moves a small pool with
  9,540 test dollars. The faked price is about the same.
- We hand Ballast the faked price on purpose, as one of its two sources. The account that passes prices on is run by the
  script, and so are both sources for the price of the dollar.
- Ballast's lender had approved this borrower and set 100,000 aside for them. The attack is an approved borrower gone bad.
- Somebody who holds both sources can still creep just under 1% a day. In
  [our test](contracts/integration-tests/tests/attack_replay.rs) that takes 42 days to pay off, with both sources held and
  nobody noticing. Holding the key of the person who reopens lending as well would defeat this check.
- While a Blend pool gets no price, its borrowers can repay but cannot take out part of their collateral, and nobody can
  be liquidated. Anybody able to move the thin market can cause that pause.
