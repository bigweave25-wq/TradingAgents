#!/usr/bin/env bash
# The ledger between runs. It holds the owner's taps, notes and own fills, and this repository is
# public: pull-request runs can read caches made on main. So the cached copy is encrypted with the
# LEDGER_BACKUP_PASSPHRASE secret, and without that secret nothing is cached at all: the run fails red
# and says why, rather than leave the ledger readable.
#
#   ledger-vault.sh pack    [dir] [vault]   dir -> vault (encrypted with PASSPHRASE)
#   ledger-vault.sh unpack  [dir] [vault]   vault -> dir
#   ledger-vault.sh restore <file> [dir]    an encrypted ledger backup (ledger.tar.gz.enc) -> dir
#
# dir defaults to desk/data and vault to desk/vault (the desk's ledger). The quant desk keeps its state
# (desk/quant-state) and its price history (desk/quant-bars) the same way (.github/workflows/quant.yml).
#
# unpack and restore never leave a half-opened ledger behind: the copy is opened into a temporary
# folder beside dir, and dir is replaced only when the whole copy opened. A copy that cannot be opened
# (the passphrase was changed, or the copy is damaged) exits 3 and leaves dir as it was. For the desk's
# own ledger, desk.yml then tries the encrypted backup artifact (restore), and stops the run if that
# fails too: it never starts or saves an empty ledger over saved state. A missing passphrase exits 1.
# EXCLUDE, when set, is a folder inside dir left out of the vault (the quant state's rebuildable cache).
set -euo pipefail

cmd=${1:-}
dir=${2:-desk/data}
vault=${3:-desk/vault}

# Opens the encrypted file $1 into dir. Returns 0 when dir now holds the saved copy, 3 otherwise.
open_encrypted() {
  local enc=$1 parent tmp
  if [ -z "${PASSPHRASE:-}" ]; then
    echo "::error::The saved $dir is encrypted, but LEDGER_BACKUP_PASSPHRASE is not set."
    return 1
  fi
  parent=$(dirname "$dir")
  mkdir -p "$parent"
  tmp=$(mktemp -d "$parent/.vault-open.XXXXXX")
  if openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:PASSPHRASE -in "$enc" 2> /dev/null |
    tar -xz -C "$tmp" 2> /dev/null && [ -d "$tmp/$dir" ]; then
    rm -rf "$dir"
    mv "$tmp/$dir" "$dir"
    rm -rf "$tmp"
    return 0
  fi
  rm -rf "$tmp"
  return 3
}

case "$cmd" in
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
      if open_encrypted "$vault/ledger.tar.gz.enc"; then
        :
      else
        status=$?
        if [ "$status" -eq 3 ]; then
          echo "::error::The cached $dir could not be opened with LEDGER_BACKUP_PASSPHRASE (changed, or the copy is damaged)."
        fi
        exit "$status"
      fi
    elif [ -f "$vault/ledger.tar.gz" ]; then
      tar -xzf "$vault/ledger.tar.gz"
    elif [ -d "$vault" ]; then
      echo "::error::The cache for $dir was restored, but it holds no ledger ($vault/ledger.tar.gz.enc is missing)."
      exit 3
    fi
    ;;
  restore)
    file=${2:-}
    dir=${3:-desk/data}
    if [ -z "$file" ] || [ ! -f "$file" ]; then
      echo "::error::No ledger backup file to restore from (${file:-none given})."
      exit 3
    fi
    if open_encrypted "$file"; then
      echo "Ledger restored from the backup $file."
    else
      status=$?
      if [ "$status" -eq 3 ]; then
        echo "::error::The ledger backup $file could not be opened with LEDGER_BACKUP_PASSPHRASE (changed, or the copy is damaged)."
      fi
      exit "$status"
    fi
    ;;
  *)
    echo "usage: ledger-vault.sh pack|unpack [dir] [vault] | restore <file> [dir]" >&2
    exit 2
    ;;
esac
