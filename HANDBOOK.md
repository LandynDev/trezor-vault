# trezor-vault cheat sheet

N = vault number (1, 2, 3). Mainnet is the default.

## Every action = 2 steps

| Step | Where | Type |
| --- | --- | --- |
| 1. Open | btcli computer | `vault-1 <btcli command>` (see the table below) |
| 2. Approve | Trezor computer | `vault approve 1`, read the summary, sign on the Trezor |

## Trezor computer commands

| Do | Type |
| --- | --- |
| Approve the open call | `vault approve N` |
| Balance, stake, open calls | `vault info N` |
| Check the setup | `vault check N` (3 lines must say `OK`) |
| Approve one of many open calls | `vault approve N --hash <0x…>` |
| Add a vault from an env file (`H`, `T`, `R`, `B`, `V`, `M`) | `vault import 1 v1.env` |
| All commands | `vault help` |
| This page in the browser | `vault guide` |

## btcli computer commands (step 1)

| Do | Type |
| --- | --- |
| Pay TAO | `vault-1 wallet transfer --dest <address> --amount <tao>` |
| Stake add | `vault-1 stake add --hotkey <hotkey> --netuid <netuid> --amount <tao>` |
| Stake remove | `vault-1 stake remove --hotkey <hotkey> --netuid <netuid> --amount <alpha>` |
| Unstake all from one hotkey | `vault-1 stake remove --hotkey <hotkey> --netuid <netuid> --all` |
| Unstake everything | `vault-1 stake unstake-all --all-hotkeys` |
| Stake move | `vault-1 stake move --origin-hotkey <hotkey> --dest-hotkey <hotkey> --origin-netuid <netuid> --dest-netuid <netuid> --amount <alpha>` |
| Stake transfer to another coldkey | `vault-1 stake transfer --dest <coldkey> --hotkey <hotkey> --origin-netuid <netuid> --dest-netuid <netuid> --amount <alpha>` |
| Any other btcli command that signs | `vault-1 <command>` |
| List open calls | `vault-1 pending` |
| This list in the terminal | `vault help` |
| Flags of one command | `vault-1 stake add --help` |

`vault-1` is btcli with the vault flags added: `-w multisig-1 --signatory <btcli wallet> --proxy-for vault-1 --no-mev-shield -n finney`. Use `vault-2` or `vault-3` for the other vaults. Plain `btcli` acts on your own wallet, not on the vault. For a stake call, approve within a few minutes. If the price moves, the call fails, nothing moves, and you open it again. For stake transfer, keep both netuids the same: a move to another subnet has no price limit.

## Before you sign: check the summary

| Line | Must be |
| --- | --- |
| `call hash` | Same as the hash that btcli printed |
| `source` | `read from the chain`. The tool read the call that btcli opened and checked its hash. You sign these same bytes. |
| `does` | Your action in plain words, for example `As vault: Transfer 1.500000000 TAO to 5… (kraken)` |
| `call` | `proxy.proxy(real=… (vault), …)`, then your action |
| Amounts and addresses | What you expect, every character |
| `WARNING` | Stop if you did not expect it. Any address with no label or name gives one. |
| `action` | `EXECUTE` |

After you sign, the output must show `"result":"Ok"`.

## One-time setup

### Trezor computer

1. `cd ~/trezor-vault && git pull`. `git rev-parse HEAD` must equal the published hash.
2. `npm ci --ignore-scripts`. Never `npm install` or `npm update`.
3. `~/.trezor-vault/vaults.json`, one entry per vault:

```json
{
  "names": { "kraken": "<address>", "my-validator": "<hotkey>" },
  "1": {
    "trezor": "<Trezor 0x address>",
    "signer": "<trezor signer 1>",
    "signers": ["<btcli signer 1>", "<trezor signer 1>", "<backup signer 1>"],
    "vault": "<vault-1>"
  }
}
```

`names` is optional: your own names for addresses you use often. The summary shows the name next to the address. An address with no name gives a `WARNING`.

4. Add to `~/.bashrc`: `alias vault='node ~/trezor-vault/vault.mjs'`. Open a new terminal.
5. `vault check 1`, `vault check 2`, `vault check 3`.

### btcli computer

1. Save the addresses of each vault in btcli. This writes 2 names to a local file. It sends nothing to the chain.

```
btcli multisig add multisig-1 --threshold 2 --signatories <btcli signer 1>,<trezor signer 1>,<backup signer 1>
btcli proxy book add --name vault-1 --address <vault-1> --proxy-type Any
```

2. `multisig_address` in the output must equal your multisig. Do steps 1 and 2 again for vaults 2 and 3.
3. Copy `rpi.sh` from this repo to the btcli computer. Add to `~/.bashrc`, then open a new terminal:

```
VAULT_WALLET_1=<btcli wallet of vault 1>
VAULT_WALLET_2=<btcli wallet of vault 2>
VAULT_WALLET_3=<btcli wallet of vault 3>
source ~/rpi.sh
```

For read commands use plain btcli, for example `btcli stake list --coldkey vault-1`.

This gives the commands `vault-1`, `vault-2`, `vault-3` and `vault help`. If all vaults use the same btcli wallet, one line is enough: `VAULT_WALLET=<btcli wallet>`.

`--no-mev-shield` is required. Without it, the Trezor computer cannot read the call.

## Rare tasks

### Cancel an open call (btcli computer)

Get `<height>-<index>` and the hash from `vault info N`.

```
btcli call Multisig.cancel_as_multi --args '{"threshold":2,"other_signatories":["<trezor signer 1>","<backup signer 1>"],"timepoint":{"height":<height>,"index":<index>},"call_hash":"<0x hash>"}' -w <btcli wallet 1> -n finney
```

If btcli says `SignatoriesOutOfOrder`, swap the 2 addresses.

### Replace a vault delegate

Add the new one first. Remove the old one second. The tool refuses to remove the last delegate.

1. btcli computer: `vault-1 proxy add --delegate <new> --proxy-type Any --delay 0`. Trezor computer: `vault approve 1`. The `WARNING` is expected.
2. btcli computer: `vault-1 proxy remove --delegate <old> --proxy-type Any --delay 0`. Trezor computer: `vault approve 1`.
3. Trezor computer: `vault check 1` shows 3 `OK`.

## Errors

| Message | Fix |
| --- | --- |
| `no pending calls` | Nothing is open. Check `vault info N`. |
| `more than one pending call` | `vault approve N --hash <0x…>` |
| `call data … not found on chain` | btcli opened it without `--no-mev-shield`. Cancel it and open it again with `vault-1`. |
| `approved, NOT executed` | One more signer must approve |
| `inner call FAILED: …SlippageTooHigh` | Price moved. Nothing moved. Open it again and approve faster. |
| `inner call FAILED: …` | The call failed, so nothing moved. Read the error name. |
| `utility.BatchInterrupted` / `ItemFailed` | Part of a batch ran. Check `vault info N`. |
| `must have exactly one proxy`, `is not an Any, delay 0 delegate`, `check FAILED` | Stop. Do not sign. Compare the addresses with your papers. |
| `evm tx reverted` | The mirror needs TAO for fees (`vault check N` shows it) |
