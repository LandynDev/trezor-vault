# trezor-vault

**How to use it: [HANDBOOK.md](HANDBOOK.md)** (1 page, also as [handbook.html](handbook.html) to open offline).

Sign Bittensor multisig calls with a Trezor. The Trezor signs one EVM tx (via MetaMask) to the proxy precompile `0x…080b`. The precompile dispatches the call as a pure proxy that the Trezor controls.

```
Trezor 0x ──blake2_256("evm:" + h160)──► mirror ──sole delegate, Any──► pure proxy ──► multisig signatory
```

## Install

1. `git clone` this repo.
2. `git rev-parse HEAD` must equal the published commit hash.
3. `npm ci --ignore-scripts`. Never `npm install` or `npm update`: the lockfile is the reviewed dependency set.

Needs Node 24 or newer.

## Commands

Mainnet is the default (`--net test` for testnet).

One-time: `alias vault='node ~/trezor-vault/vault.mjs'` in `~/.bashrc`, and `~/.trezor-vault/vaults.json` (below).

### Daily use

| Command | Does |
| --- | --- |
| `vault approve N` | Approve the open call of vault N. The call is read from the chain and shown in plain words first. `--hash <0x…>` picks one of many. `--call <0xhex>` when the call data is not on chain. |
| `vault info N` | Vault balance, delegates, stake, and open calls |
| `vault check N` | Check the config against the chain. `FAIL` on any extra delegate of the vault, the multisig, the mirror or any signer. Exit code is not 0 on any `FAIL`. |
| `vault import 1 v1.env` | Add vault 1 to the config from an env file (`H` trezor, `T` signer, `R`, `B`, `V` vault; `M` multisig, checked against `R`, `T`, `B`) |
| `vault help` | List all commands (`--help` and `-h` also work) |
| `vault guide` | Open the cheat sheet (`handbook.html`) in the browser |

### Setup and low-level

| Command | Does |
| --- | --- |
| `vault mirror <h160>` | ss58 mirror of an EVM address |
| `vault address --signers a,b,c [--threshold 2]` | Multisig address |
| `vault create-signer --from <h160> [--index 0]` | Spawn the pure proxy. Record the printed height, extIndex and index. |
| `vault pending --signers a,b,c [--threshold 2]` | List open multisig calls |
| `vault delegates <ss58>` | Delegates (type, delay) and free balance of an account |
| `vault sign --from <h160> --signer <proxy> --signers a,b,c --transfer-to <ss58> --amount <tao>` | Open or approve a transfer |
| `vault sign … --call <0xhex>` | Same, for any call |
| `vault sign … --create-vault [--index 0]` | Spawn a pure proxy that the multisig controls. Record the printed height, extIndex and index. |
| `vault sign … --proxy-for <ss58> …` | Run the call as that pure proxy (`Proxy.proxy` inside `as_multi`, same call hash as btcli) |
| `vault sign … --proxy-for <ss58> --add-delegate <ss58>` | Add an Any, delay 0 delegate to the pure proxy |
| `vault sign … --proxy-for <ss58> --remove-delegate <ss58>` | Remove one. A delegate cannot remove itself, so one always stays. |
| `… --vault N` | Fill `--net --from --signer --signers --threshold --proxy-for` from the config. A flag that differs from the config is an error. `--vault` always fills `--proxy-for`, so use the explicit flags for `sign --create-vault`. |

Config file, one entry per vault:

```json
{ "names": { "kraken": "5…" }, "1": { "trezor": "0x…", "signer": "5…", "signers": ["5…", "5…", "5…"], "vault": "5…" } }
```

`trezor` is `--from`, `signer` is `--signer`, `vault` is `--proxy-for`. Optional: `threshold` (default 2), `net` (default `main`), and `names` at the top level: your own names for addresses, shown next to the address by `approve` and `info`. A named address gives no "unknown address" `WARNING`.

On the btcli computer, `rpi.sh` gives `vault-N <btcli command>`: btcli with `-w multisig-N --signatory <wallet> --proxy-for vault-N --no-mev-shield -n finney` added. It refuses flags that change the signer, wallet or network, and the `evm`, `weights` and `axon` commands, which do not act as the vault. `vault help` prints the recipes. `vault import N <file.env>` saves the addresses in btcli; it reads the file as text and never runs it.

`create-signer`, `sign` and `approve` print a local URL. Open it in a browser with MetaMask, check the summary, then sign on the Trezor.

## Checks

| Check | Why |
| --- | --- |
| `pinned.mjs` reads the raw bytes of the common calls and builds `as_multi` itself. For those calls, the action shown and the checks of the call use only that. Delegates, open calls, prices and the result are still the node's word: use your own node if you do not trust a public one. The tool refuses to sign when the node describes a call differently. | The node supplies the decoder, so a lying node could show a theft as a small transfer |
| The tool disconnects from the node before it prints the summary. `terminal.mjs` removes control codes from all output. | A node must not change the summary while you read it |
| Any call with no layout in `pinned.mjs` is refused, also inside a batch. No flag changes this. | Only the node could say what that call does |
| `WARNING` when funds go to one signer, and when the price limit of a stake call is missing, or more than 10% worse than the price now or the recent average | One stolen signer key must not be enough to take funds |
| The call hash matches the one the other signatories see | It proves that all signers approve the same call |
| `create-signer` and `--create-vault` compute the new address without the node, and refuse a different one. `vault pure` does the same for an existing account. | A node could give the address of a thief. A delegate list does not prove that an account has no key. Also look up a new address on a block explorer: its only delegate must be its creator. |
| `sign` refuses a proxy with any delegate other than the mirror | Built in |
| `sign --proxy-for` refuses unless the multisig is an Any, delay 0 delegate of the pure proxy. It warns on any extra delegate. | Every delegate can move the funds |
| `sign` and `approve` fail if the multisig call, a proxied call, or a batch item inside it returns an error | A failed inner call still reports `MultisigExecuted Ok` |
| `approve` runs the same checks as `sign`. It takes the call only if its hash equals the pending hash, and prints the `source` of the call. | The Trezor signs blind: the terminal summary is the only check |
| `approve` prints `WARNING` when the call does not run as the configured vault, changes delegates, moves a whole balance, or names an address with no label | These calls can move or lock the funds |
| `sign` and `approve` check every `proxy.proxy` at every depth of the call: the account that runs it must be an Any, delay 0 delegate of its `real` | A proxied call can hide inside a batch |
| `sign` and `approve` refuse `proxy.killPure`, `proxy.removeProxies` as a proxied account, and the removal of a delegate by itself | The funds of a pure proxy with no delegate are lost |
| `approve` prints every call in plain words (`does`), then every argument in full | A cut argument could hide an address |
| The mined EVM tx must match the job: from, to, data, chain, value 0 | Built in |
