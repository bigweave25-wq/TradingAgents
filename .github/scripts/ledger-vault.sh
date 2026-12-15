#!/usr/bin/env bash
# The ledger between runs. It holds the owner's taps, notes and own fills, and this repository is
# public: pull-request runs can read caches made on main. So the cached copy is encrypted with the
# LEDGER_BACKUP_PASSPHRASE secret when it is set. Without it the cache keeps a plain copy, as before,
# and says so.
#
#   ledger-vault.sh pack     desk/data  -> desk/vault (encrypted when PASSPHRASE is set)
#   ledger-vault.sh unpack   desk/vault -> desk/data
set -euo pipefail

vault=desk/vault
case "${1:-}" in
  pack)
    rm -rf "$vault"
    mkdir -p "$vault"
    if [ -n "${PASSPHRASE:-}" ]; then
      tar -cz desk/data | openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:PASSPHRASE \
        -out "$vault/ledger.tar.gz.enc"
    else
      echo "::warning::No LEDGER_BACKUP_PASSPHRASE secret, so the cached ledger is not encrypted."
      tar -cz desk/data > "$vault/ledger.tar.gz"
    fi
    ;;
  unpack)
    if [ -f "$vault/ledger.tar.gz.enc" ]; then
      if [ -z "${PASSPHRASE:-}" ]; then
        echo "::error::The cached ledger is encrypted, but LEDGER_BACKUP_PASSPHRASE is not set."
        exit 1
      fi
      openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:PASSPHRASE \
        -in "$vault/ledger.tar.gz.enc" | tar -xz
    elif [ -f "$vault/ledger.tar.gz" ]; then
      tar -xzf "$vault/ledger.tar.gz"
    fi
    ;;
  *)
    echo "usage: ledger-vault.sh pack|unpack" >&2
    exit 2
    ;;
esac
