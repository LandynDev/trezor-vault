# trezor-vault helper for the btcli computer (bash). It needs btcli 11.3.0.
# In ~/.bashrc:   VAULT_WALLET=<btcli wallet name>; source ~/trezor-vault/rpi.sh
# Optional:       VAULTS="1 2 3"  VAULT_NETWORK=finney  VAULT_WALLET_2=<other wallet>  VAULT_BTCLI=btcli
# One time, per vault N: save its 2 addresses in btcli under the names multisig-N and vault-N (see HANDBOOK.md).

vault_help() {
  local n=${1:-N}
  cat <<HELP
vault-$n <btcli command>   opens the call as vault-$n (commands that sign only). It adds these flags for you:
                          -w multisig-$n --signatory <wallet> --proxy-for vault-$n --no-mev-shield -n ${VAULT_NETWORK:-finney}
Then, on the Trezor computer: vault approve $n

  Pay TAO          vault-$n wallet transfer --dest <address> --amount <tao>
  Stake add        vault-$n stake add --hotkey <hotkey> --netuid <netuid> --amount <tao>
  Stake remove     vault-$n stake remove --hotkey <hotkey> --netuid <netuid> --amount <alpha>
  Unstake 1 hotkey vault-$n stake remove --hotkey <hotkey> --netuid <netuid> --all
  Unstake all      vault-$n stake unstake-all --all-hotkeys
  Stake move       vault-$n stake move --origin-hotkey <hotkey> --dest-hotkey <hotkey> --origin-netuid <netuid> --dest-netuid <netuid> --amount <alpha>
  Stake transfer   vault-$n stake transfer --dest <coldkey> --hotkey <hotkey> --origin-netuid <netuid> --dest-netuid <netuid> --amount <alpha>
  Add delegate     vault-$n proxy add --delegate <address> --proxy-type Any --delay 0
  Any other call   vault-$n call <Pallet.function> --args '<json>'

  Read commands    plain btcli, for example: btcli stake list --coldkey vault-$n
  Open calls       vault-$n pending
  Flags of a call  vault-$n stake add --help
  This text        vault help

Rules: stake calls: approve within a few minutes. Plain "btcli" acts on your own wallet, NOT on the vault.
HELP
}

vault_btcli() {
  local n=$1 wallet_of="VAULT_WALLET_$1"
  local wallet=${!wallet_of:-${VAULT_WALLET:-}} network=${VAULT_NETWORK:-finney}
  shift
  case "${1:-help}" in
    help | --help | -h) vault_help "$n" ;;
    pending) ${VAULT_BTCLI:-btcli} multisig pending -w "multisig-$n" -n "$network" "${@:2}" ;;
    *)
      [ -n "$wallet" ] || { echo "set VAULT_WALLET (or VAULT_WALLET_$n) to your btcli wallet name" >&2; return 1; }
      local arg
      for arg in "$@"; do
        case "$arg" in -n | --network | -w | --wallet | --wallet-name | --signatory | --proxy-for | --mev-shield)
          echo "vault-$n sets $arg itself: remove it (network: VAULT_NETWORK, wallet: VAULT_WALLET_$n)" >&2; return 1 ;;
        esac
      done
      ${VAULT_BTCLI:-btcli} "$@" -w "multisig-$n" --signatory "$wallet" --proxy-for "vault-$n" --no-mev-shield -n "$network"
      ;;
  esac
}

# `vault help` works on both computers. The other vault commands need the Trezor.
function vault {
  case "${1:-help}" in
    help | --help | -h) vault_help ;;
    *) echo "vault $1 runs on the Trezor computer. Here: vault-N <btcli command>, or vault help" >&2; return 1 ;;
  esac
}

for n in ${VAULTS:-1 2 3}; do
  case "$n" in
    *[!A-Za-z0-9_]*) echo "VAULTS: \"$n\" skipped: use letters, digits and _ only" >&2 ;;
    *) eval "vault-$n() { vault_btcli $n \"\$@\"; }" ;;
  esac
done
unset n
