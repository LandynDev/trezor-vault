# trezor-vault helper for the btcli computer (bash). Tested with btcli 11.3.0 and 11.3.7.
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

  Read commands    plain btcli, for example: btcli stake list --coldkey vault-$n
  Open calls       vault-$n pending
  Flags of a call  vault-$n stake add --help
  One-time setup   vault import 1 ~/v1.env   (saves the addresses in btcli)
  This text        vault help

Rules: stake calls: approve within a few minutes. Plain "btcli" acts on your own wallet, NOT on the vault.
HELP
}

# Stops on an argument that changes who signs or where, or on a command that ignores the vault flags.
vault_refuses() {
  local n=$1 arg
  shift
  for arg in "$@"; do
    case "$arg" in
      -n* | -w* | --network* | --wallet | --wallet=* | --wallet-name* | --wallet-path* | --signator* | --other-signator* | --signer* | --multisig* | --proxy-for* | --mev-shield* | --*-endpoints*)
        echo "vault-$n does not accept $arg (network: VAULT_NETWORK, wallet: VAULT_WALLET_$n)" >&2; return 0 ;;
      evm | weights | axon)
        echo "btcli $arg signs with a key of this computer, not as the vault: not available in vault-$n" >&2; return 0 ;;
    esac
  done
  return 1
}

vault_btcli() {
  local n=$1 wallet_of="VAULT_WALLET_$1"
  local wallet=${!wallet_of:-${VAULT_WALLET:-}} network=${VAULT_NETWORK:-finney}
  shift
  case "${1:-help}" in
    help | --help | -h) vault_help "$n" ; return ;;
  esac
  vault_refuses "$n" "$@" && return 1
  if [ "$1" = pending ]; then
    ${VAULT_BTCLI:-btcli} multisig pending -w "multisig-$n" -n "$network" "${@:2}"
    return
  fi
  [ -n "$wallet" ] || { echo "set VAULT_WALLET (or VAULT_WALLET_$n) to your btcli wallet name" >&2; return 1; }
  ${VAULT_BTCLI:-btcli} "$@" -w "multisig-$n" --signatory "$wallet" --proxy-for "vault-$n" --no-mev-shield -n "$network"
}

# Saves the addresses of vault N in btcli. It reads the env file as text and never runs it.
vault_import() {
  local n=$1 file=$2 key out R T B V M mode=() network=${VAULT_NETWORK:-finney}
  [[ $n =~ ^[A-Za-z0-9_]+$ && -r $file ]] || { echo "usage: vault import N <file.env>" >&2; return 1; }
  for key in R T B V M; do
    printf -v "$key" %s "$(sed -nE "s/^[[:space:]]*(export[[:space:]]+)?$key[[:space:]]*=[[:space:]]*[\"']?([^\"'[:space:]#]*).*/\2/p" "$file")"
    [[ ${!key} =~ ^5[1-9A-HJ-NP-Za-km-z]{47}$ ]] || { echo "$file: $key must be set once, to an ss58 address" >&2; return 1; }
  done
  # Newer btcli versions make another kind of multisig address unless you ask for the standard one.
  [[ $(COLUMNS=200 ${VAULT_BTCLI:-btcli} multisig add --help 2>&1) == *--account-mode* ]] && mode=(--account-mode legacy)
  out=$(${VAULT_BTCLI:-btcli} --json -n "$network" multisig add "multisig-$n" --overwrite --threshold 2 --signatories "$R,$T,$B" "${mode[@]}" 2>&1) || { echo "$out" >&2; echo "vault-$n is NOT ready: run this import again" >&2; return 1; }
  if [[ $out != *"\"multisig_address\": \"$M\""* ]]; then
    ${VAULT_BTCLI:-btcli} multisig remove "multisig-$n" >/dev/null
    echo "$file: R, T, B do not give the multisig M. vault-$n is NOT ready." >&2
    return 1
  fi
  out=$(${VAULT_BTCLI:-btcli} -n "$network" proxy book add --name "vault-$n" --address "$V" --proxy-type Any 2>&1) || { echo "$out" >&2; echo "vault-$n is NOT ready: run this import again" >&2; return 1; }
  printf 'vault-%s saved in btcli\nmultisig   %s (equals M)\nvault      %s (compare with your papers)\n' "$n" "$M" "$V"
}

# `vault help` and `vault import` work on both computers. The other vault commands need the Trezor.
function vault {
  case "${1:-help}" in
    help | --help | -h) vault_help ;;
    import) vault_import "${2:-}" "${3:-}" ;;
    *) echo "vault $1 runs on the Trezor computer. Here: vault-N <btcli command>, vault import, or vault help" >&2; return 1 ;;
  esac
}

for n in ${VAULTS:-1 2 3}; do
  case "$n" in
    *[!A-Za-z0-9_]*) echo "VAULTS: \"$n\" skipped: use letters, digits and _ only" >&2 ;;
    *) eval "vault-$n() { vault_btcli $n \"\$@\"; }" ;;
  esac
done
unset n
