# Runbook: key rotation

There is no alert for this. Use it for a planned rotation or a suspected leak. Run the
[shell setup](README.md#shell-setup) first, and find your case:

| Key | Where it lives | How long |
|---|---|---|
| [SEP-10 secret](#sep-10-server-secret) | `SEP10_SERVER_SECRET` on the API | Minutes |
| [Vault AppRole secret id](#vault-approle-secret-id) | `VAULT_SECRET_ID` | Minutes |
| [Price publisher](#price-publisher-vault-transit) | Vault Transit | 48 hours |
| [Keeper](#keeper) | Vault Transit | Needs a redeploy of the lending contracts |

## Symptom

A secret appeared in a log, chat or commit; someone with access left; an operator account sent a transaction
nobody recognises; or `verify against` errors appear after someone changed a Vault key.

## Impact

- **SEP-10 secret**: whoever has it can sign login challenges that look like ours. It cannot move funds or
  create a session: a session needs the customer's signature.
- **AppRole secret id**: whoever has it can sign as every key its policy allows, until it is destroyed.
- **Publisher key**: whoever has it can publish prices and sign NAV. The guard's bands limit each move.
- **Keeper key**: whoever has it can call the keeper-only functions, liquidation included, where the contract
  allows them.

## Immediate checks

```bash
view "$PRICE_GUARD_CID" roles                          # the addresses the contract accepts today
vault read -format=json "transit/keys/$KEY_NAME" | jq '.data | {latest_version, exportable, keys}'
```

**If a leak is suspected, contain it first.** Transit keys do not leave Vault unless `exportable` is `true`, so
cutting off access to Vault stops the attacker without waiting for the contract: do
[AppRole secret id](#vault-approle-secret-id) now, then rotate the key itself.

## SEP-10 server secret

Logins in progress fail with 401 and must be started again (a challenge lasts 5 minutes). Sessions already
issued keep working, because `JWT_SIGNING_SECRET` signs those. The account never needs funding.

```bash
# 1. Generate a keypair: address first, then secret. The secret is shown once, so clear the terminal after.
dc exec -T api node --input-type=module -e \
  'import { Keypair } from "@stellar/stellar-sdk"; const k = Keypair.random(); console.log(k.publicKey()); console.log(k.secret())'

# 2. Put the secret in SEP10_SERVER_SECRET in deploy/.env.prod, or in the file SEP10_SERVER_SECRET_FILE names.
#    If both are set, SEP10_SERVER_SECRET wins.

# 3. Recreate the API.
dc up -d --no-deps --force-recreate api

# 4. Verify: a new challenge must come from the new address.
curl -fsS "https://$API_DOMAIN/v1/auth/challenge" -H 'content-type: application/json' \
  -d "{\"account\":\"$ADMIN\"}" | jq -r .transaction | stellar tx decode | jq -r .tx.tx.source_account
```

Tell any integrator that pins the old address. If sessions may be compromised too, also replace
`JWT_SIGNING_SECRET` (`openssl rand -hex 32`) and recreate the API: that logs everyone out.

## Vault AppRole secret id

No contract change is needed. `ROLE` is the AppRole name.

```bash
# 1. Issue a new secret id, put it in VAULT_SECRET_ID in deploy/.env.prod, and recreate the signers.
vault write -f -field=secret_id "auth/approle/role/$ROLE/secret-id"
dc up -d --no-deps --force-recreate price-guard keeper

# 2. Destroy the old secret id. This does not end tokens it already issued.
vault write "auth/approle/role/$ROLE/secret-id/destroy" secret_id="$OLD_SECRET_ID"

# 3. After a leak, end those tokens too. This revokes EVERY AppRole login, so recreate the signers again.
vault token revoke -mode=path auth/approle
dc up -d --no-deps --force-recreate price-guard keeper
```

After a leak, do step 2 and step 3 before issuing the new one. The signers stop until they have it.

## Price publisher (Vault Transit)

> [!WARNING]
> Never run `vault write -f transit/keys/<name>/rotate` on an operator key. A new version is a new Stellar
> address. The running service keeps the old address and refuses Vault's signatures at once, with
> `returned a signature that does not verify against G...`. After a restart it signs as an address the contract
> does not know. Vault cannot go back to the earlier version. Create a **new key name** instead.

The contract holds the publisher in two places, and each has its own 48-hour timelock: the `price_publisher`
role, and the NAV key of **every** asset. Queue them together. The old key keeps publishing meanwhile.

```bash
# 1. Create the new key, and give the services' Vault policy `read` on transit/keys/<name> and `update` on
#    transit/sign/<name>.
VAULT_NAME=price-publisher-2027
vault write -f "transit/keys/$VAULT_NAME" type=ed25519

# 2. Its raw public key in hex, and its Stellar address.
PUB_B64=$(vault read -format=json "transit/keys/$VAULT_NAME" | jq -r '.data.keys["1"].public_key')
NEW_HEX=$(printf %s "$PUB_B64" | base64 -d | od -An -tx1 | tr -d ' \n')
NEW_PUBLISHER=$(dc exec -T price-guard node --input-type=module -e \
  'import { StrKey } from "@stellar/stellar-sdk"; console.log(StrKey.encodeEd25519PublicKey(Buffer.from(process.argv[1], "base64")))' "$PUB_B64")

# 3. Fund the address: see low-balance.md, "create it instead".

# 4. Queue the role change, then the NAV key once per asset. Each call prints an id: write them down.
stellar contract invoke --id "$PRICE_GUARD_CID" --network "$NETWORK" --source admin -- \
  queue_role_change --role '"PricePublisher"' --new_address "$NEW_PUBLISHER"
stellar contract invoke --id "$PRICE_GUARD_CID" --network "$NETWORK" --source admin -- \
  queue_config --admin "$ADMIN" --change "{\"IssuerPubKey\":[\"$ASSET\",\"$NEW_HEX\"]}"

# 5. Check what is queued. `executes_at` is a Unix time.
view "$PRICE_GUARD_CID" pending_role_change --id "$ROLE_CHANGE_ID"
view "$PRICE_GUARD_CID" pending_config --id "$CONFIG_ID"
```

`configure_issuer_key` cannot do this: once an asset has a key, a different one is rejected with
`rotating issuer key must be queued via queue_config`.

After 48 hours, switch over in one sitting. Nothing is published between the first command and the last.

```bash
dc stop price-guard
stellar contract invoke --id "$PRICE_GUARD_CID" --network "$NETWORK" --source admin -- \
  execute_role_change --id "$ROLE_CHANGE_ID"
stellar contract invoke --id "$PRICE_GUARD_CID" --network "$NETWORK" --source admin -- \
  execute_config --id "$CONFIG_ID"                     # once per asset
# Set PRICE_PUBLISHER_VAULT_KEY_NAME to the new name in deploy/.env.prod, then:
dc up -d --no-deps --force-recreate price-guard
```

Verify, then remove the old key from the Vault policy and update `PRICE_PUBLISHER` in the deploy env file:

```bash
view "$PRICE_GUARD_CID" roles                          # price_publisher is the new address
view "$PRICE_GUARD_CID" guarded_price --asset "$ASSET" # status Ok, and ts is recent
dc logs --since 5m price-guard | grep -E 'cycle complete|cycle failed'
```

`Registry` stores the same role. Repeat `queue_role_change` and `execute_role_change` with `$REGISTRY_CID` so
the two agree.

## Keeper

`CreditLine`, `PledgeVault` and `RepoDvp` fix the keeper address when they are initialized and have no
`queue_role_change`. **The keeper key cannot be rotated on them without redeploying**: plan it with
engineering. If the key may be compromised, `dc stop keeper`, cut off Vault access as above, and escalate. While
the keeper is stopped, margin calls, liquidations and repo unwinds do not run.

## When to escalate

**Escalate to the security lead and the admin signers at once when** any key may have leaked, when the Vault key
is `exportable` or the leaked value is a raw secret (cutting off Vault does not contain that), when someone ran
`rotate` on an operator key, or when the keeper key is involved.

## Post-incident notes

Record which key and why, the old and new addresses, change ids and transaction hashes, when the old key stopped
being accepted, and what it signed during the exposure. Never write the secret itself in the record.

## Verification status

Checked on 2026-12-24.

- **Simulated on testnet, nothing sent** (`--send=no`, `stellar` 30.1.0): `roles`, `pending_role_change`,
  `queue_role_change` and `queue_config` with `IssuerPubKey`, against the deployment in
  [`TESTNET_DEPLOYMENT.md`](../../TESTNET_DEPLOYMENT.md). `queue_role_change` does not exist on its `CreditLine`.
- **Run on a Vault 2.2.3 dev server:** key creation, the address and hex conversion, the AppRole commands, and
  `rotate` against this repository's `VaultTransitSigner`, which failed as the warning says. Destroying a secret id
  left its token working; `revoke -mode=path` ended it.
- **Run locally:** reading the server address out of a SEP-10 challenge with `stellar tx decode`.
- **Not run:** the two `execute_*` calls (they need the admin key and a 48-hour wait), the `dc` commands (no
  Docker host was available) and a full rotation. Do one on testnet before relying on this for mainnet.
