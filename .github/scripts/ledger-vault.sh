#!/usr/bin/env bash
# The ledger between runs. It holds the owner's taps, notes and own fills, and this repository is
# public: pull-request runs can read caches made on main. So the cached copy is encrypted with the
# LEDGER_BACKUP_PASSPHRASE secret, and without that secret nothing is cached at all: the run fails red
# and says why, rather than leave the ledger readable.
#
#   ledger-vault.sh pack   [dir] [vault]   dir -> vault (encrypted when PASSPHRASE is set)
#   ledger-vault.sh unpack [dir] [vault]   vault -> dir
#
# dir defaults to desk/data and vault to desk/vault (the desk's ledger). The quant desk keeps its state
# (desk/quant-state) and its price history (desk/quant-bars) the same way (.github/workflows/quant.yml).
# EXCLUDE, when set, is a folder inside dir left out of the vault (the quant state's rebuildable cache).
set -euo pipefail

dir=${2:-desk/data}
vault=${3:-desk/vault}
case "${1:-}" in
  pack)
    rm -rf "$vault"
    mkdir -p "$vault"
    if [ -n "${PASSPHRASE:-}" ]; then
      tar -cz ${EXCLUDE:+--exclude="$EXCLUDE"} "$dir" |
        openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:PASSPHRASE \
          -out "$vault/ledger.tar.gz.enc"
    else
      echo "::error::No LEDGER_BACKUP_PASSPHRASE secret, so $dir is not cached: this public repository's pull-request runs could read a plain copy. Add the secret (any long random phrase) to keep the desk's history between runs."
      exit 1
    fi
    ;;
  unpack)
    if [ -f "$vault/ledger.tar.gz.enc" ]; then
      if [ -z "${PASSPHRASE:-}" ]; then
        echo "::error::The cached $dir is encrypted, but LEDGER_BACKUP_PASSPHRASE is not set."
        exit 1
      fi
      openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:PASSPHRASE \
        -in "$vault/ledger.tar.gz.enc" | tar -xz
    elif [ -f "$vault/ledger.tar.gz" ]; then
      tar -xzf "$vault/ledger.tar.gz"
    fi
    ;;
  *)
    echo "usage: ledger-vault.sh pack|unpack [dir] [vault]" >&2
    exit 2
    ;;
esac
