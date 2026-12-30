#!/bin/sh
# bob#613: an account of its own for a private talk, on a Mac. docs/private-talk-account.md
#
#   sudo sh private-talk-account.sh setup <agent> <folder> <sha256 of its SHA256SUMS>
#   sudo sh private-talk-account.sh check
#   sudo sh private-talk-account.sh remove [--without-revoke]
#
# It makes five things: the folder $DIR, the account, its home, one file for sshd and, where macOS
# has a list of the accounts that may log in with ssh, an entry there. $DIR/made names each one before
# it is made. `remove` takes away what is named there and nothing else, also after a cut run; the same
# `setup` again repairs.
set -eu
umask 022
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
cd /

NAME=_bobtalk
DIR=/Library/bob-talk
LIVE=/Users/$NAME
RULE=/private/etc/ssh/sshd_config.d/bob-talk.conf
LIST=com.apple.access_ssh

stop() {
  echo "Stopped: $*" >&2
  exit 1
}
as() { sudo -H -u "$NAME" -- "$@"; }
listed() { grep -qsx "$1" "$DIR/made"; }
there() {
  case $1 in
    account) dscl . -read "/Users/$NAME" >/dev/null 2>&1 ;;
    home) [ -e "$LIVE" ] || [ -L "$LIVE" ] ;;
    rule) [ -e "$RULE" ] || [ -L "$RULE" ] ;;
    entry) there account && dseditgroup -o checkmember -m "$NAME" "$LIST" >/dev/null 2>&1 ;;
  esac
}
has_sum() { echo "$1  $2" | shasum -a 256 -c >/dev/null 2>&1; }
# What sshd does with a login, by the configuration file $2.
login_of() { /usr/sbin/sshd -T -f "$2" -C "user=$1,host=localhost,addr=127.0.0.1"; }

# Reads a file of the folder as the folder's owner, not as root: a link there opens nothing more.
fetch() {
  sudo -u "$owner" cat "$folder/$1" </dev/null >"$DIR/new/$1" || stop "$folder/$1 cannot be read"
}
# The same for a file that SHA256SUMS lists. One that is in $DIR already is not read again.
take() {
  sum=$(awk -v f="$1" '$2 == f { print $1 }' "$DIR/new/SHA256SUMS")
  if has_sum "$sum" "$DIR/$1"; then return; fi
  echo "Reading $1"
  fetch "$1"
  has_sum "$sum" "$DIR/new/$1" || stop "$1 is not the file that SHA256SUMS lists"
}
# Writes a file into the account's home, as that account.
give() { as sh -c 'umask 077; mkdir -p "${1%/*}"; cat >"$1"' sh "$LIVE/$2" <"$DIR/new/$1"; }

setup() {
  agent=$1 folder=$2 owner=$(stat -f %Su "$2")
  case $agent in '' | *[!a-z0-9-]*) stop "an agent's name has a-z, 0-9 and - only" ;; esac
  if [ -s "$DIR/agent" ] && [ "$(cat "$DIR/agent")" != "$agent" ]; then
    stop "$NAME belongs to $(cat "$DIR/agent"). Use remove first."
  fi
  for thing in account home rule; do
    if there "$thing" && ! listed "$thing"; then
      stop "the $thing of $NAME is there, but not from this script. Nothing was changed."
    fi
  done
  # An empty folder is what a run leaves that was cut between these two lines.
  if [ ! -f "$DIR/made" ]; then
    if [ -e "$DIR" ]; then rmdir "$DIR" || stop "$DIR is not from this script"; fi
    mkdir "$DIR"
    : >"$DIR/made"
  fi

  rm -rf "$DIR/new"
  mkdir -m 700 "$DIR/new"
  fetch SHA256SUMS
  has_sum "$3" "$DIR/new/SHA256SUMS" || stop "SHA256SUMS is not the list you were given"
  for part in node bob.tgz llama-server model.gguf bob.yaml grant.json oauth-client.json; do
    take "$part"
  done
  fetch key.pub
  head -n 1 "$DIR/new/key.pub" >"$DIR/new/key"
  echo "This makes the account $NAME. The key that may log in:"
  ssh-keygen -lf "$DIR/new/key"
  printf 'Does your own computer show the same SHA256 for its key? [y/n] '
  read -r answer || answer=
  [ "$answer" = y ] || stop "Nothing was changed outside $DIR."

  # sshd: tried beside the real configuration first, for this account and for two others.
  cat >"$DIR/new/rule" <<END
Match User $NAME
  AuthorizedKeysFile $DIR/keys
  AuthenticationMethods publickey
  ForceCommand $DIR/login
  DisableForwarding yes
  PermitUserRC no
  ClientAliveInterval 15
  ClientAliveCountMax 3
END
  config=/etc/ssh/sshd_config
  printf 'Include %s\nInclude %s\n' "$DIR/new/rule" "$config" >"$DIR/new/config"
  login_of "$NAME" "$DIR/new/config" | grep -qix "forcecommand $DIR/login" ||
    stop "sshd does not take the rule"
  for other in "${SUDO_USER:-root}" "$owner"; do
    [ "$(login_of "$other" "$DIR/new/config")" = "$(login_of "$other" $config)" ] ||
      stop "the rule would change the login of $other"
  done

  # From here on the system changes. The programs and the login rule come before the account.
  for thing in account home rule; do listed "$thing" || echo "$thing" >>"$DIR/made"; done
  echo "$agent" >"$DIR/new/agent"
  echo "restrict,pty $(cat "$DIR/new/key")" >"$DIR/new/keys"
  cat >"$DIR/new/login" <<END
#!/bin/sh
# sshd starts this for each login of $NAME, whatever the client asks for.
cd "\$HOME" || exit 1
if [ -t 0 ]; then exec "$DIR/node" "$DIR/bob/bin/bob" talk "$agent"; fi
exec "$DIR/node" "$DIR/bob/bin/bob" google sign-in --agent "$agent" --grant "\$HOME/grant.json"
END
  for part in node bob.tgz llama-server model.gguf agent keys login; do
    # The rights first: a run that is cut here must leave a node that can still revoke.
    file=$DIR/new/$part
    [ -e "$file" ] || file=$DIR/$part
    chown root:wheel "$file"
    chmod -N "$file"
    case $part in node | llama-server | login) chmod 755 "$file" ;; *) chmod 644 "$file" ;; esac
    [ "$file" = "$DIR/$part" ] || mv "$file" "$DIR/$part"
  done
  mkdir "$DIR/new/bob"
  tar -xzf "$DIR/bob.tgz" -C "$DIR/new/bob" --strip-components 1 --no-same-owner
  chmod -R u=rwX,go=rX "$DIR/new/bob"
  if [ -e "$DIR/bob" ]; then mv "$DIR/bob" "$DIR/new/old"; fi
  mv "$DIR/new/bob" "$DIR/bob"
  mv "$DIR/new/rule" "$RULE"

  if ! dscl . -read "/Users/$NAME" UniqueID 2>/dev/null | grep -q '^UniqueID: '; then
    # A number under 500 is hidden at the login screen. macOS takes new ones from below.
    id=499
    while dscl . -list /Users UniqueID | awk '{ print $2 }' | grep -qx "$id"; do id=$((id - 1)); done
    dscl . -create "/Users/$NAME"
    dscl . -create "/Users/$NAME" UniqueID "$id"
  fi
  dscl . -create "/Users/$NAME" PrimaryGroupID 20
  dscl . -create "/Users/$NAME" RealName "Private talk with $agent"
  dscl . -create "/Users/$NAME" NFSHomeDirectory "$LIVE"
  dscl . -create "/Users/$NAME" UserShell /bin/sh
  dscl . -create "/Users/$NAME" Password '*'
  dscl . -create "/Users/$NAME" IsHidden 1
  if ! there home; then mkdir -m 700 "$LIVE"; fi
  chown "$NAME:staff" "$LIVE"
  chmod 700 "$LIVE"
  give bob.yaml "agents/$agent/bob.yaml"
  give grant.json grant.json
  give oauth-client.json .bob/host/google/oauth-client.json
  if dscl . -read "/Groups/$LIST" >/dev/null 2>&1 && ! there entry; then
    echo entry >>"$DIR/made"
    dseditgroup -o edit -a "$NAME" -t user "$LIST"
  fi
  rm -rf "$DIR/new"
  check
}

# Says what is wrong, if anything is: what bob itself does not look at.
check() {
  wrong=0
  must() { # a sentence, then the command that has to succeed
    sentence=$1
    shift
    if "$@" >/dev/null 2>&1; then echo "ok     $sentence"; else echo "WRONG  $sentence" && wrong=1; fi
  }
  only_root() {
    loose='( ! -user root -o -perm +022 -o -acl -o -type l )'
    # shellcheck disable=SC2086
    [ -z "$(find / /Library /private /private/etc /private/etc/ssh "${RULE%/*}" -maxdepth 0 $loose
      find "$DIR" "$RULE" $loose)" ]
  }
  # Started without a way to the folders where other accounts can put a library.
  alone() {
    as sandbox-exec -p '(version 1)(allow default)(deny file-read* (subpath "/opt")
      (subpath "/usr/local") (subpath "/Volumes") (subpath "/Users"))' "$DIR/$1" --version
  }
  [ -s "$DIR/agent" ] || stop "there is no account of this script"
  agent=$(cat "$DIR/agent")
  yaml=$LIVE/agents/$agent/bob.yaml
  must "only root can change the programs, the model, the login and the folders above" only_root
  must "the account starts node, with nothing from folders of others" alone node
  must "the account starts llama-server, with nothing from folders of others" alone llama-server
  must "the account can read the model" as test -r "$DIR/model.gguf"
  must "bob is complete" as "$DIR/node" "$DIR/bob/bin/bob" --version
  must "bob.yaml names this program" as grep -q "program: $DIR/llama-server" "$yaml"
  must "bob.yaml names this model file" as grep -q "model_file: $DIR/model.gguf" "$yaml"
  must "nobody else can open the account's home" [ "$(stat -f %Su:%Lp "$LIVE")" = "$NAME:700" ]
  must "a login of the account starts bob and nothing else" \
    sh -c "/usr/sbin/sshd -T -C user=$NAME,host=localhost,addr=127.0.0.1 | grep -qix 'forcecommand $DIR/login'"
  if dscl . -read "/Groups/$LIST" >/dev/null 2>&1; then
    must "macOS lets the account log in with ssh" there entry
  fi
  [ "$wrong" = 0 ] || stop "see WRONG above. The same setup again repairs what it has made."
  echo "Ready: ssh $NAME@$(hostname)"
}

remove() {
  if [ ! -f "$DIR/made" ]; then
    if [ -e "$DIR" ]; then rmdir "$DIR" || stop "$DIR is not from this script"; fi
    echo "There is nothing of this script to remove."
    return
  fi
  temp=
  if listed account && there account; then
    # An open talk holds a lock that the revoke needs.
    if pkill -U "$NAME"; then sleep 2; fi
    agent=$(cat "$DIR/agent")
    grant=$LIVE/.bob/host/google/$agent/policy.json
    if [ -e "$grant" ] || [ -e "$grant.tmp" ]; then
      if ! as "$DIR/node" "$DIR/bob/bin/bob" google revoke --agent "$agent"; then
        [ "$1" = --without-revoke ] || stop "Google has not taken bob's access back; the account stays."
        echo "Take bob's access away yourself: myaccount.google.com/connections"
      fi
    fi
    temp=$(as getconf DARWIN_USER_DIR 2>/dev/null) || temp= # half an account has none
    if listed entry && there entry; then dseditgroup -o edit -d "$NAME" -t user "$LIST"; fi
    pkill -U "$NAME" || true
    dscl . -delete "/Users/$NAME"
  fi
  # Only now: without the rule, sshd would look for keys in the home.
  if listed rule; then rm -f "$RULE"; fi
  if listed home; then rm -rf "$LIVE"; fi
  # The folder that macOS makes for each account's temporary files.
  case $temp in /var/folders/*/*/0/) rm -rf "${temp%0/}" || echo "macOS keeps ${temp%0/}" ;; esac
  find "$DIR" -mindepth 1 -maxdepth 1 ! -name made -exec rm -rf {} +
  rm "$DIR/made"
  rmdir "$DIR"
  echo "Removed: the account $NAME, its home, its login rule and $DIR."
}

[ "$(id -u)" = 0 ] || stop "run this with sudo"
case ${1:-}:$# in
  setup:4) setup "$2" "$3" "$4" ;;
  check:1) check ;;
  remove:1) remove "" ;;
  remove:2) case $2 in --without-revoke) remove "$2" ;; *) stop "remove knows --without-revoke only" ;; esac ;;
  *) stop "use setup <agent> <folder> <sha256>, check, or remove [--without-revoke]" ;;
esac
