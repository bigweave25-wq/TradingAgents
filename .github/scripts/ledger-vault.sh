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
# A cached copy that cannot be opened (the passphrase was changed, or the copy is damaged) stops the run
# for the quant desk's folders. For the desk's own ledger (no dir given) it is set aside with a loud
# warning and the run goes on with an EMPTY paper ledger, saved at the end of the run under the current
# passphrase: the old taps, notes and paper fills are given up. A missing passphrase is still an error.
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
      if ! openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:PASSPHRASE \
        -in "$vault/ledger.tar.gz.enc" 2> /dev/null | tar -xz 2> /dev/null; then
        if [ -n "${2:-}" ]; then
          echo "::error::The cached $dir could not be opened with LEDGER_BACKUP_PASSPHRASE (changed, or the copy is damaged)."
          exit 1
        fi
        msg="The saved desk ledger could not be opened with the current LEDGER_BACKUP_PASSPHRASE (it was changed, or the copy is damaged). It is set aside and this run starts a NEW, EMPTY paper ledger: the old taps, notes and paper fills are given up. If that was not meant, put the old passphrase back before the next run."
        echo "::warning::$msg"
        [ -n "${GITHUB_STEP_SUMMARY:-}" ] && printf '### Fresh paper ledger\n\n%s\n' "$msg" >> "$GITHUB_STEP_SUMMARY"
        rm -rf "$dir"
        mv "$vault/ledger.tar.gz.enc" "$vault/ledger.tar.gz.enc.unreadable"
      fi
    elif [ -f "$vault/ledger.tar.gz" ]; then
      tar -xzf "$vault/ledger.tar.gz"
    fi
    ;;
  *)
    echo "usage: ledger-vault.sh pack|unpack [dir] [vault]" >&2
    exit 2
    ;;
esac
