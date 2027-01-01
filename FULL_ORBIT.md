# Second Source: one fake price, two lenders

**Ballast lends dollars against tokenized Treasuries, and it will not lend on a price that only one source vouches for.
This is that rule under attack, on Stellar testnet, next to a lender without it.**

Entry for Stellar Hacks: Full Orbit. Testnet only. Not audited.

In February 2026 somebody made one tiny trade in a quiet market on Stellar. It moved a Treasury token's price from about
$1.05 to about $106, and a lending pool that believed that price lent out about
[$10.2 million](https://www.halborn.com/blog/post/explained-the-yieldblox-hack-february-2026).

We fake a price the same way and ask two lenders for 100,000 dollars against shares worth 1,590.

<!-- replay:start -->
| | One-price lender | Ballast |
|---|---|---|
| Asked for | 100,000 | 100,000 |
| Lent to the attacker | **100,000** | **0** |

Every step is a transaction, the refusals included:

| | What happened | Result | Transaction |
|---|---|---|---|
| 1 | An honest borrower draws 500 from Ballast | paid | [open](https://stellar.expert/explorer/testnet/tx/fd4ef7b2564d0896fc9cbbd51d7759c88f9135355840d8b08f5dcbfb4a5869d3) |
| 2 | The attacker spends 9,540 in a thin market and the price goes from $1.06 to $106 | traded | [open](https://stellar.expert/explorer/testnet/tx/193367121b1dfdf2ac79224d1a701c8e133abd3133415e36e9c6e4a1211e89e0) |
| 3 | The one-price pool lends 100,000 against shares worth 1,590 | paid | [open](https://stellar.expert/explorer/testnet/tx/70525c7adc80cbb87bbafb10ac48565411ecb71e18579afc3e311cbfcd48c614) |
| 4 | Ballast is told the same faked price | noted | [open](https://stellar.expert/explorer/testnet/tx/482e68075c440bba8ce028a5e855e1eb9ac2199b4a17e4da907cca693df96098) |
| 5 | Ballast refuses the same loan | **refused** | [open](https://stellar.expert/explorer/testnet/tx/22215bc529b1831f6f6e20e738b869dd515c1d0b3f330c663f19dc1e6789bc01) |
| 6 | The honest borrower can still pay back 100 | paid | [open](https://stellar.expert/explorer/testnet/tx/59948be27640ef3f7aa3b1c6f6db7b8d478da3eff9e901d044903d3a51c57489) |
| 7 | With the fund's stolen key, the attacker signs $106 as the official price | noted | [open](https://stellar.expert/explorer/testnet/tx/e07f1afb43cafecbba88811e0187c4b0aa49896c7805be1346a22b08b557e34f) |
| 8 | Both sources agree on the lie, and Ballast still refuses | **refused** | [open](https://stellar.expert/explorer/testnet/tx/1594a5318af69a94aaee6bfed8faa2a18114b0b8cf4f857a1f7b7e5fdd7a83e8) |
| 9 | The attacker sells back and the market returns to $1.06 | traded | [open](https://stellar.expert/explorer/testnet/tx/c0f5bb869f6413ed3fc9b23b332a6f024f77e431d3bb431721f371a84371a352) |
| 10 | Both sources tell the truth again, and lending stays shut | noted | [open](https://stellar.expert/explorer/testnet/tx/5ff95b9c17122ba4161952a76c96797753b0b64330c8207be58dca596a093af2) |
| 11 | Even an honest loan waits until a person has looked | **refused** | [open](https://stellar.expert/explorer/testnet/tx/fea53e8d34245ae44e92c8721ba83252cd08135eb31b92eb438f08c0ebfd922b) |
| 12 | A person checks the price and reopens lending | noted | [open](https://stellar.expert/explorer/testnet/tx/eb1b96b3fb191a647ca0fbb9a955176be8070644bcc2fada688282646cd65401) |
| 13 | The honest borrower draws 100 again | paid | [open](https://stellar.expert/explorer/testnet/tx/4f485367c599b72e333a7dc6e92a16079094ffac9d63840eaa4eb77c30f38187) |

| Contract | Testnet address |
|---|---|
| Ballast price check | [`CDWERL4E2737HURJMEIHMKKIW5DNZEDWZ4JGURRK3DMK7VKHJS5EEJ5A`](https://stellar.expert/explorer/testnet/contract/CDWERL4E2737HURJMEIHMKKIW5DNZEDWZ4JGURRK3DMK7VKHJS5EEJ5A) |
| Ballast credit line | [`CA75WZN567GC24MMNNGSB2D3JSFPN4UJRIW7M6P2JEODHVA7GY4ERKBB`](https://stellar.expert/explorer/testnet/contract/CA75WZN567GC24MMNNGSB2D3JSFPN4UJRIW7M6P2JEODHVA7GY4ERKBB) |
| Ballast collateral vault | [`CDO7IMY6ZH7FTM4I5DY3RA2TI5H6F4GV2YJ6QOSZETGMFT2ECPRRYSCW`](https://stellar.expert/explorer/testnet/contract/CDO7IMY6ZH7FTM4I5DY3RA2TI5H6F4GV2YJ6QOSZETGMFT2ECPRRYSCW) |
| One-price lender | [`CBLXJV7UIBZDATCQNAHWGJ3VJG2Q5HUMDYSNKFYUYMFNI5HI6K2Z7OYI`](https://stellar.expert/explorer/testnet/contract/CBLXJV7UIBZDATCQNAHWGJ3VJG2Q5HUMDYSNKFYUYMFNI5HI6K2Z7OYI) |
| Thin market | [`CBPOAUS6BWHZMGCUOVLYYOS3TUSV7QBJAIWFS4QTAB33LCK4UGUD646W`](https://stellar.expert/explorer/testnet/contract/CBPOAUS6BWHZMGCUOVLYYOS3TUSV7QBJAIWFS4QTAB33LCK4UGUD646W) |
<!-- replay:end -->

## Check it, or run it yourself

You need Node 22.12 or newer and pnpm. No wallet, no keys, no Rust.

```bash
pnpm install
pnpm replay:verify                              # checks every step above against the ledger
pnpm replay:run                                 # the whole attack again: new accounts, new contracts
pnpm --filter @ballast/attack-replay dev        # the side-by-side page, on http://localhost:5174
```

`replay:run` replaces `proofs/attack-replay.json` with your run, and the page then shows yours. Add
`--out some-file.json` to keep the recorded one.

The same story runs offline against the real contracts, with a control:

```bash
cd contracts && cargo test -p ballast-integration-tests --test attack_replay
```

The control is `the_same_draw_goes_through_if_the_guard_believes_the_fake_price`. It swaps the price check for one that
believes $106, and the attacker gets the 100,000. So it is the price check that stops the loan, not some other limit.

## Why Ballast says no

| The attacker controls | What Ballast sees | What it does |
|---|---|---|
| The market | The market says $106, the fund says $1.06 | Lends nothing until they agree. Clears by itself when they do |
| The market and the fund's signing key | Both say $106, a hundredfold jump | Lends nothing, and stays shut until a person has checked and reopened it |

In both cases people who already borrowed can pay back and take their collateral home. Only new loans stop.

The rules are in [`contracts/price-guard`](contracts/price-guard/README.md), and
[`contracts/credit-line`](contracts/credit-line/README.md) asks it before every loan.

## Built during the event, and before it

The event opened on 14 December 2026. The last commit before it is `3bb8d38`.

| New in this entry | Already there |
|---|---|
| [`scripts/attack-replay.mjs`](scripts/attack-replay.mjs): the live attack, and the check of the record | The Ballast lending contracts: price check, credit line, collateral vault |
| [`apps/attack-replay`](apps/attack-replay): the side-by-side page | The services and the web console |
| [`contracts/replay-market`](contracts/replay-market/src/lib.rs) and [`contracts/replay-naive-pool`](contracts/replay-naive-pool/src/lib.rs): the thin market and the one-price lender | |
| [`attack_replay.rs`](contracts/integration-tests/tests/attack_replay.rs): the same story as contract tests | |

Ballast is open source, and its contributors also changed the existing contracts during the event.
`git log 3bb8d38..` lists every commit since it opened.

## What is not real

- The dollars and the fund shares are test tokens, and every account belongs to the script.
- The one-price lender is a stand-in written for this replay. It is not YieldBlox's or Blend's code. It does refuse this
  same loan when the price is honest.
- The real attack moved an exchange price with one tiny trade that an oracle then reported. Ours moves a small pool with
  9,540 test dollars. The faked price is about the same.
- We hand Ballast the faked price on purpose, as one of its two sources. The account that passes prices on is run by the
  script.
- Ballast's lender had approved this borrower and set 100,000 aside for them. The attack is an approved borrower gone bad.
- If an attacker held the market, the fund's key and the key of the person who reopens lending, this check would not
  stop them.
