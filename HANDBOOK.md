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
| Check the setup | `vault check N` (every line must say `OK`) |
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
| Unstake everything. One call covers at most 16 subnets per hotkey: look at `vault info 1` after it, and repeat if stake is left. | `vault-1 stake unstake-all --all-hotkeys` |
| Stake move | `vault-1 stake move --origin-hotkey <hotkey> --dest-hotkey <hotkey> --origin-netuid <netuid> --dest-netuid <netuid> --amount <alpha>` |
| Stake transfer to another coldkey | `vault-1 stake transfer --dest <coldkey> --hotkey <hotkey> --origin-netuid <netuid> --dest-netuid <netuid> --amount <alpha>` |
| List open calls | `vault-1 pending` |
| This list in the terminal | `vault help` |
| Flags of one command | `vault-1 stake add --help` |

`vault-1` is btcli with the vault flags added: `-w multisig-1 --signatory <btcli wallet> --proxy-for vault-1 --no-mev-shield -n finney`. Use `vault-2` or `vault-3` for the other vaults. Plain `btcli` acts on your own wallet, not on the vault. For a stake call, approve within a few minutes. With a price limit and `partial fill NOT allowed`, the call fails if the price moves past the limit: nothing moves, and you open it again. With `partial fill allowed`, a part can trade. A call that says `at ANY price` trades at any price. For stake transfer, keep both netuids the same: a move to another subnet has no price limit.

## Before you sign: check the summary

| Line | Must be |
| --- | --- |
| `call hash` | Same as the hash that btcli printed. This does not help if the btcli computer is hacked: read the `does` lines. |
| `source` | `read from the chain`. The tool read the call that btcli opened and checked its hash. |
| `does` | Your action in plain words, for example `As vault: Transfer 1.500000000 TAO to 5… (kraken)`. There must be one line for each action, and no more. |
| `call` | `proxy.proxy(real=… (vault), …)`, then your action |
| Amounts and addresses | What you expect, every character |
| `WARNING` | Stop if you did not expect it. See the table below. |
| `action` | `EXECUTE` |

| `WARNING` | Means |
| --- | --- |
| `unknown address` | The address has no label or name. Compare every character. |
| `ONE key controls that account` | The funds go to one signer, not to the multisig. |
| `no price limit` | The stake trades at any price. Normal for `unstake-all`, and for `stake transfer` to another subnet. |
| `price limit … worse than the price now` or `… the recent average price` | The limit does not protect you. Someone can push the price before you sign. Compare the price with a second source. If it does not match, do not sign. |
| `changes who controls the account` | Normal only when you replace a delegate. |

After you sign, the output must show `result     Ok`.

The link to open must start with exactly `http://127.0.0.1:` and a port number. Read the summary again on that page.

A lying node cannot change what the `does` and `call` lines say. But these things are only the node's word, and it can fake them without a `WARNING`:

| What | Do |
| --- | --- |
| The price | Before each stake trade, compare the price limit in the `does` line with the price on a website that you open yourself |
| Balances, stake, delegates, open calls | Compare with a block explorer after setup, and when something looks wrong. Best: use your own node. |
| The result | After a large action, look at the vault address on a block explorer. A fake result cannot change what you signed. |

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

All 6 values are required.

### 2. Trezor computer

Needs Node 24 or newer (`node -v`).

1. Get the code. First time: `git clone https://github.com/LandynDev/trezor-vault ~/trezor-vault`. Update: `cd ~/trezor-vault && git checkout main && git pull`.
2. `cd ~/trezor-vault && git rev-parse HEAD` must equal the hash of the version you reviewed. Keep that hash on paper or in a password manager, not only on GitHub.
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

Each import must say `equals M`. Compare `M` and `V` with your papers. Each check must show `OK` on every line.

6. Prove that nobody has a key for `T` and `V`. `vault check` cannot see this. Use the numbers that you recorded when you made them (`RECORD THIS`: height, extIndex, index). This works offline.

```
vault pure <H> <height of T> <extIndex of T> <index of T>
vault pure <M> <height of V> <extIndex of V> <index of V>
```

The first must print `T`. The second must print `V`. If another account made the vault, use that account in the place of `M`. No numbers: find the `PureCreated` event of the account on a block explorer. If the address is different, send nothing to it.

For a new `T` or `V`, also look it up on a block explorer before you send funds. Its only delegate must be the mirror (for `T`) or the multisig (for `V`).

7. Optional: add names for addresses you use often to `~/.trezor-vault/vaults.json`, next to `"1"`. The summary shows the name. An address with no name gives a `WARNING`.

```json
"names": { "kraken": "<address>", "my-validator": "<hotkey>" }
```

### 3. btcli computer

1. `btcli --version`. This page was tested with 11.3.0 and 11.3.7.
2. Copy `rpi.sh` from this repo to the home folder. `sha256sum rpi.sh` must print the same hash on both computers.
3. Add to the end of `~/.bashrc`, with the wallet names from `btcli wallet list`. The wallet of vault N is the one with the address `R` of `vN.env`.

```
VAULT_WALLET_1=<btcli wallet of vault 1>
VAULT_WALLET_2=<btcli wallet of vault 2>
VAULT_WALLET_3=<btcli wallet of vault 3>
source ~/rpi.sh
```

4. Open a new terminal. Save the addresses of each vault in btcli. btcli saves them in local files. It also reads from the chain, so it needs the network. It sends nothing.

```
vault import 1 ~/v1.env
vault import 2 ~/v2.env
vault import 3 ~/v3.env
```

Each import must say `equals M`. Compare `V` with your papers. If an import fails, run it again: it replaces the old entry.

5. `vault help` shows the commands. `vault-1 pending` must run with no error.

If all vaults use the same btcli wallet, one line is enough: `VAULT_WALLET=<btcli wallet>`. For read commands use plain btcli, for example `btcli stake list --coldkey vault-1`.

`vault-N` adds `--no-mev-shield`. It is required: without it, the Trezor computer cannot read the call.

### 4. First test: the vault pays itself

MetaMask must have the Trezor account `H` and the network Bittensor EVM (chain id 964). `vault check 1` must show some TAO on the `mirror` line: it pays the fees.

1. btcli computer: `vault-1 wallet transfer --dest <V of v1.env> --amount 0.01`. The vault pays itself, so no funds leave it.
2. Trezor computer: `vault approve 1`. Check the summary (see "Before you sign"). Open the printed URL in the browser with MetaMask and sign on the Trezor.
3. The output must show `result     Ok`. `vault info 1` must show no open call.
4. Do the same for vaults 2 and 3.

## Rare tasks

### Cancel an open call (btcli computer)

Get `<height>-<index>` and the hash from `vault info N`.

```
btcli call Multisig.cancel_as_multi --args '{"threshold":2,"other_signatories":["<trezor signer 1>","<backup signer 1>"],"timepoint":{"height":<height>,"index":<index>},"call_hash":"<0x hash>"}' -w <btcli wallet 1> -n finney
```

If btcli says `SignatoriesOutOfOrder`, swap the 2 addresses.

### Replace a vault delegate (new multisig)

The new multisig removes the old one. This proves that the new one works before the old one is gone. The tool refuses the other way around.

1. Make a new env file, `v1-new.env`: `H`, the new `R`, `T`, `B`, `M`, and the same `V`. Compare `M` with your papers. If `T` is new, prove it first (setup part 2, step 6).
2. btcli computer: `vault-1 proxy add --delegate <new M> --proxy-type Any --delay 0`. Trezor computer: `vault approve 1`. The `WARNING` is expected. Compare every character of the address.
3. Trezor computer: delete the `"1"` entry in `~/.trezor-vault/vaults.json`, then `vault import 1 ~/v1-new.env`.
4. btcli computer: `vault import 1 ~/v1-new.env`. It replaces the old entry. Set `VAULT_WALLET_1` if the btcli wallet changed, and open a new terminal.
5. btcli computer: `vault-1 proxy remove --delegate <old M> --proxy-type Any --delay 0`. Trezor computer: `vault approve 1`. Then look at the delegates of the vault on a block explorer, also if the tool shows an error. Only the new `M`: continue. Both: the new multisig did not work yet, but it has control of the vault. Try this step again, or remove the new one with the old one: delete the `"1"` entry, import the old `v1.env` on both computers, set the old `VAULT_WALLET_1`, then do this step with `--delegate <new M>`.
6. Trezor computer: `vault check 1` shows `OK` on every line.

## Errors

| Message | Fix |
| --- | --- |
| `no pending calls` | Nothing is open. Check `vault info N`. |
| `more than one pending call` | `vault approve N --hash <0x…>` |
| `call data … not found on chain` | Opened without `--no-mev-shield`, opened too long ago, or opened by a Trezor signer. If the btcli wallet opened it: cancel it, then open it again with `vault-1`. If the Trezor opened it with `vault sign`: this tool cannot cancel it. It cannot run without a second approval, but its deposit stays locked. |
| `approved, NOT executed` | One more signer must approve |
| `inner call FAILED: …SlippageTooHigh` | The price moved, so this trade did not run. One trade: open it again and approve faster. A batch: see the next row. |
| `inner call FAILED: …` | This call did not run. But in a batch, the calls before or after it can be done. Look at the vault on a block explorer before you open it again. |
| `utility.BatchInterrupted` / `ItemFailed` | Part of a batch ran. Check `vault info N`. |
| `must have exactly one proxy`, `is not an Any, delay 0 delegate`, `check FAILED` | Stop. Do not sign. Compare the addresses with your papers. |
| `refusing: this tool cannot read the call with number …` | Only transfers, stake calls, delegate changes and batches of these can be signed. There is no way around this: only the node could say what another call does, and a node can lie. To add a call, add its layout to `pinned.mjs` from the chain source. |
| `refusing: … cannot remove itself` | See "Replace a vault delegate". |
| `refusing: the node describes … differently` | Do not sign. The node lies, or a runtime upgrade changed the call and this tool needs an update. |
| `evm tx reverted` | The node says that nothing moved. Check on a block explorer before you sign again. Often the mirror needs TAO for fees (`vault check N` shows it), or the call was already approved or cancelled (`vault info N`). |
| `The Trezor SIGNED and the transaction was sent` | The action can be done, also when an error is shown above it. Look at the vault on a block explorer before you open or sign it again. |
| `vault "1" is already in …` | The vault is already in the config. To replace it, delete its entry in `~/.trezor-vault/vaults.json`, then import again. |
| `refusing: the node gives … as the new account` | Do not use that address and send nothing to it. The node lies. |
