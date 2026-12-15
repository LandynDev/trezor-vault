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

Do the 4 parts in this order. The multisigs and vaults must already exist. Setup sends nothing to the chain until part 4.

### 1. Env files

One file per vault: `v1.env`, `v2.env`, `v3.env`. Put all of them in the home folder of both computers. They hold public addresses only.

```
H=<Trezor 0x address>
T=<trezor signer>
R=<btcli signer>
B=<backup signer>
M=<multisig>
V=<vault>
```

### 2. Trezor computer

Needs Node 24 or newer (`node -v`).

1. Get the code. First time: `git clone https://github.com/LandynDev/trezor-vault ~/trezor-vault`. Update: `cd ~/trezor-vault && git checkout main && git pull`.
2. `cd ~/trezor-vault && git rev-parse HEAD` must equal the newest commit hash on GitHub.
3. `npm ci --ignore-scripts`. Never `npm install`, `npm update` or `npm audit fix`, also when npm suggests it.
4. Add to `~/.bashrc`: `alias vault='node ~/trezor-vault/vault.mjs'`. Open a new terminal.
5. Import and check each vault:

```
vault import 1 ~/v1.env
vault import 2 ~/v2.env
vault import 3 ~/v3.env
vault check 1
vault check 2
vault check 3
```

Each import must say `equals M`. Each check must show 3 `OK` and no `WARNING`.

6. Optional: add names for addresses you use often to `~/.trezor-vault/vaults.json`, next to `"1"`. The summary shows the name. An address with no name gives a `WARNING`.

```json
"names": { "kraken": "<address>", "my-validator": "<hotkey>" }
```

### 3. btcli computer

1. `btcli --version`. This page was tested with 11.3.0.
2. Save the addresses in btcli under short names. `multisig_address` in the output must equal `M`. If btcli says `already exists`, compare with `btcli multisig list` and `btcli proxy book list`.

```
for n in 1 2 3; do
  ( source ~/v$n.env
    btcli multisig add multisig-$n --threshold 2 --signatories $R,$T,$B
    btcli proxy book add --name vault-$n --address $V --proxy-type Any )
done
```

3. Copy `rpi.sh` from this repo to the home folder.
4. Add to the end of `~/.bashrc`, with the wallet names from `btcli wallet list`. The wallet of vault N is the one with the address `R` of `vN.env`.

```
VAULT_WALLET_1=<btcli wallet of vault 1>
VAULT_WALLET_2=<btcli wallet of vault 2>
VAULT_WALLET_3=<btcli wallet of vault 3>
source ~/rpi.sh
```

5. Open a new terminal. `vault help` shows the commands. `vault-1 pending` must run with no error.

If all vaults use the same btcli wallet, one line is enough: `VAULT_WALLET=<btcli wallet>`. For read commands use plain btcli, for example `btcli stake list --coldkey vault-1`.

`vault-N` adds `--no-mev-shield`. It is required: without it, the Trezor computer cannot read the call.

### 4. First test: a small transfer

1. btcli computer: `vault-1 wallet transfer --dest <R of v1.env> --amount 0.01`
2. Trezor computer: `vault approve 1`. Check the summary (see "Before you sign"). Open the printed URL in the browser with MetaMask and sign on the Trezor.
3. The output must show `"result":"Ok"`. `vault info 1` must show no open call.
4. Do the same for vaults 2 and 3.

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
