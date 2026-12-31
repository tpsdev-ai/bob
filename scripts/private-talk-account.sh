#!/bin/sh
# bob#613: an account of its own for a private talk, on a Mac. docs/private-talk-account.md
#
#   sudo sh private-talk-account.sh setup <agent> <folder> <sha256 of its SHA256SUMS>
#   sudo sh private-talk-account.sh check
#   sudo sh private-talk-account.sh remove [--without-revoke]
#
# It makes five things: the folder $DIR, the account, its home, one file for sshd and, where macOS
# has a list of the accounts that may log in with ssh, an entry there. $DIR comes with the record
# `made` in it. Before the script makes one of the others, it writes there how to know it again.
# `remove` takes away what it knows again, also after a cut run.
set -eu
umask 022
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
# Elsewhere `[a-z]` has capital letters in it, and names sort in another order than sshd's.
export LC_ALL=C
cd /

NAME=_bobtalk
DIR=/Library/bob-talk
LIVE=/Users/$NAME
SSHD=/etc/ssh/sshd_config
# Among matching `Match` blocks sshd uses the first value for each of these settings, so this has to be
# the first file in its folder.
RULE=/private/etc/ssh/sshd_config.d/000-bob-talk.conf
LIST=com.apple.access_ssh
MARK="private-talk-account.sh made this folder and:"
AS_BEFORE="The account, its home and the rule for sshd are as before."
BREAK='
'

stop() {
  echo "Stopped: $*" >&2
  exit 1
}
as() { sudo -H -u "$NAME" -- "$@"; }
# A command can print a matching answer and then fail. So what decides something is read first, with a
# look at the status, and then the shell compares. A `$(...)` inside `[ ... ]` hides the status, and a
# pipeline has only the one of its last command.
ours() {
  if [ ! -d "$DIR" ] || [ -L "$DIR" ] || [ ! -f "$DIR/made" ]; then return 1; fi
  owners=$(stat -f %u "$DIR" "$DIR/made") || stop "macOS does not say whose $DIR is."
  first=$(head -n 1 "$DIR/made") || stop "the record in $DIR cannot be read."
  [ "$owners" = "0${BREAK}0" ] && [ "$first" = "$MARK" ]
}
# Whether $2 is one of the lines of $1, and whether one of them ends with it.
has() { case $BREAK$1$BREAK in *"$BREAK$2$BREAK"*) ;; *) return 1 ;; esac; }
ends() { case $1$BREAK in *"$2$BREAK"*) ;; *) return 1 ;; esac; }
# Whether the record has the line $1.
listed() {
  [ -e "$DIR/made" ] || return 1
  record=$(cat "$DIR/made") || stop "the record in $DIR cannot be read."
  has "$record" "$1"
}
# What the record says after the word $1.
made() { [ ! -e "$DIR/made" ] || sed -n "s/^$1 //p" "$DIR/made"; }
# Whether macOS has the name $2 in $1. No answer is not a no: it stops the script.
known() {
  names=$(dscl . -list "$1") || stop "macOS does not say which names $1 has."
  has "$names" "$2"
}
# Sets `own`, the number of the script's account, if it has one, and `others`, the lines of all others.
numbers() {
  lines=$(dscl . -list /Users UniqueID) || stop "macOS does not say which numbers are taken."
  own=
  others=$BREAK$lines$BREAK
  case $others in
    *"$BREAK$NAME "*)
      own=${others#*"$BREAK$NAME "}
      others=${others%%"$BREAK$NAME "*}$BREAK${own#*"$BREAK"}
      own=${own%%"$BREAK"*}
      own=${own##* }
      ;;
  esac
}
# Whether one of the others has the number $1.
taken() { ends "$others" " $1"; }
# Whether something is at $1. On a case-insensitive volume `-e` also finds the name in other letters
# (_BobTalk). But its no can be an error, so `find` has to agree with it.
exists() {
  if [ -e "$1" ] || [ -L "$1" ]; then return 0; fi
  { seen=$(find "${1%/*}" -maxdepth 1 -iname "${1##*/}") && [ -z "$seen" ]; } ||
    stop "macOS does not say whether $1 is there."
  return 1
}
there() {
  case $1 in
    account) known /Users "$NAME" ;;
    home) exists "$LIVE" ;;
    rule) exists "$RULE" ;;
    entry)
      known /Groups "$LIST" || return 1
      # macOS says no with status 67. Another status is an error, also with the same words.
      rc=0
      said=$(dseditgroup -o checkmember -m "$NAME" "$LIST" 2>&1) || rc=$?
      case $rc:$said in
        0:yes*) ;;
        "67:no $NAME is NOT a member of $LIST") return 1 ;;
        *) stop "macOS does not say whether $NAME is in $LIST." ;;
      esac
      ;;
  esac
}
# Whether the account, the home or the rule that is there is this script's. That the script wanted to
# make one is no proof: after a cut run somebody else can have made a thing of that name.
known_again() {
  case $1 in
    account)
      name=$(dscl . -read "/Users/$NAME" RealName) || stop "macOS does not say whose account $NAME is."
      mark=$(made account) || stop "the record in $DIR cannot be read."
      [ -n "$mark" ] || return 1
      case $name in *"($mark)") ;; *) return 1 ;; esac
      # To macOS two accounts with one number are one: the same files, and one end for all their programs.
      numbers
      if [ "$own" ] && taken "$own"; then
        stop "another account has the number of $NAME, too: $own. Nothing was changed. Give that one a number of its own, and leave the home where it is."
      fi
      ;;
    home)
      if [ ! -d "$LIVE" ] || [ -L "$LIVE" ]; then return 1; fi
      of=$(stat -f %u "$LIVE") || stop "macOS does not say whose $LIVE is."
      listed "number $of" || return 1
      # When the account is gone, another one can get its number, and a home of its own in this place.
      numbers
      ! taken "$of"
      ;;
    rule)
      [ ! -L "$RULE" ] || return 1
      sum=$(shasum -a 256 <"$RULE") || stop "$RULE cannot be read."
      listed "rule $sum"
      ;;
  esac
}
only_ours() {
  for thing in account home rule; do
    case $thing in account) what="account $NAME" ;; home) what="home $LIVE" ;; rule) what="file $RULE" ;; esac
    if there "$thing" && ! known_again "$thing"; then
      stop "the $what is there, but not from this script. Nothing was changed. Move it away first."
    fi
  done
}
# Sets `id`, the number of the account. One without gets it here: a run can be cut before that.
number() {
  numbers
  id=$own
  if [ -z "$id" ]; then
    # A number under 500 is hidden at the login screen. macOS takes new ones from below.
    id=499
    while taken "$id"; do id=$((id - 1)); done
    dscl . -create "/Users/$NAME" UniqueID "$id"
  fi
  # The home is known by this number, so it is written down only when the account has it.
  listed "number $id" || echo "number $id" >>"$DIR/made"
}
# Runs a `pkill`. It says 1 when there is nothing to end.
end_all() {
  said=0
  "$@" || said=$?
  case $said in 0) sleep 2 ;; 1) ;; *) stop "the programs of $NAME could not be ended." ;; esac
}
has_sum() { echo "$1  $2" | shasum -a 256 -c >/dev/null 2>&1; }

# What sshd has to say for a login of the account. The two `none` switch off other sources of keys.
VALUES="  AuthorizedKeysFile $DIR/keys
  AuthorizedKeysCommand none
  TrustedUserCAKeys none
  AuthenticationMethods publickey
  ForceCommand $DIR/login
  DisableForwarding yes
  PermitUserRC no
  ClientAliveInterval 15
  ClientAliveCountMax 3"
# Whether sshd with the configuration file $1 says all of that.
rule_holds() (
  said=$(/usr/sbin/sshd -T -f "$1" -C "user=$NAME,host=localhost,addr=127.0.0.1") || exit 1
  IFS=$BREAK
  for line in $VALUES; do printf '%s\n' "$said" | grep -qixF "${line#  }" || exit 1; done
)
# Whether the Include is the first directive, and the rule's file the first one in the folder $1. What
# then holds for a login, `rule_holds` asks for one connection.
rule_first() {
  line=$(awk '!/^[[:space:]]*(#|$)/ { print tolower($1), $2; exit }' "$SSHD") || return 1
  where=$1
  set -- "$where"/*
  [ "$line" = "include $SSHD.d/*" ] && [ "$1" = "$where/${RULE##*/}" ]
}
# What sshd starts for each login of the account, whatever the client asks for.
login() {
  cat <<END
#!/bin/sh
cd "\$HOME" || exit 1
if [ -t 0 ]; then
  exec "$DIR/node" "$DIR/bob/bin/bob" talk "$agent" --agents-root "$DIR/agents"
fi
exec "$DIR/node" "$DIR/bob/bin/bob" google sign-in --agent "$agent" --grant "\$HOME/grant.json"
END
}

# Reads a file of the folder with the rights of the folder's owner, who can also be root.
fetch() {
  (umask 077 && sudo -u "$owner" cat "$folder/$1" </dev/null >"$DIR/new/$1") ||
    stop "$folder/$1 cannot be read. $AS_BEFORE"
}
# The same for a file that SHA256SUMS lists. When the one in $DIR has the right sum, no new copy is
# made.
take() {
  sum=$(awk -v f="$1" '$2 == f { print $1 }' "$DIR/new/SHA256SUMS")
  if has_sum "$sum" "$DIR/$1"; then return; fi
  echo "Reading $1"
  fetch "$1"
  has_sum "$sum" "$DIR/new/$1" || stop "$1 is not the file that SHA256SUMS lists."
}
# Where this run has a part: newly read, or kept.
at() { if [ -e "$DIR/new/$1" ]; then echo "$DIR/new/$1"; else echo "$DIR/$1"; fi; }
# Only root may change the file, and everybody may read it.
open_to_read() {
  chown root:wheel "$1"
  chmod -N "$1"
  case $1 in */node | */llama-server | */login) chmod 755 "$1" ;; *) chmod 644 "$1" ;; esac
}
# Whether the bob in the folder $2, started with the node $1, reads this program and this model in the
# settings on stdin. Not as root.
names_ours() {
  sudo -u nobody "$1" --input-type=module -e '
    import { readFileSync } from "node:fs";
    const [, bob, dir] = process.argv;
    try {
      const { readPrivateAnswers } = await import(`${bob}/dist/shell/bob-yaml.js`);
      const { program, modelFile } = readPrivateAnswers(readFileSync(0, "utf8"))?.server ?? {};
      if (program !== `${dir}/llama-server` || modelFile !== `${dir}/model.gguf`) process.exit(1);
    } catch (err) {
      console.error(err.message);
      process.exit(1);
    }
  ' "$2" "$DIR"
}
# Puts the new folder $1 in the place of the old one. A run that is cut between the two `mv` leaves
# the old one aside; `swap_back` finds it.
swap() {
  if [ -e "$DIR/$1" ]; then mv "$DIR/$1" "$DIR/new/old-$1"; fi
  mv "$DIR/new/$1" "$DIR/$1"
}
swap_back() {
  for part in bob agents; do
    if [ ! -e "$DIR/$part" ] && [ -e "$DIR/new/old-$part" ]; then
      mv "$DIR/new/old-$part" "$DIR/$part"
    fi
  done
}
# Writes a file into the account's home, as that account: a new one, that other ordinary accounts
# cannot read.
give() {
  as sh -c 'umask 077 && mkdir -p "${1%/*}" && rm -f "$1.new" && cat >"$1.new" && mv -f "$1.new" "$1"' \
    sh "$LIVE/$2" <"$DIR/new/$1"
}

setup() {
  agent=$1 folder=$2
  case $agent in
    '' | -* | *[!a-z0-9-]*) stop "an agent's name has a-z, 0-9 and - only, and no - in front." ;;
  esac
  [ ${#agent} -le 64 ] || stop "an agent's name has 64 characters at most."
  case $folder in /*) ;; *) stop "give the whole path of the folder, from / on." ;; esac
  owner=$(stat -f %Su "$folder")
  if exists "$DIR"; then
    ours || stop "$DIR is there, but not from this script. Nothing was changed."
    if [ -s "$DIR/agent" ]; then
      before=$(cat "$DIR/agent") || stop "$DIR/agent cannot be read."
      [ "$before" = "$agent" ] || stop "$NAME belongs to $before. Use remove first."
    fi
  fi
  only_ours
  if [ ! -e "$DIR" ]; then
    # It gets its name with the record in it: so no run leaves a folder there that nobody knows.
    new=$(mktemp -d /private/var/tmp/bob-talk.XXXXXX)
    echo "$MARK" >"$new/made"
    chmod 755 "$new"
    mv "$new" "$DIR"
  fi
  chown root:wheel "$DIR" "$DIR/made"
  chmod -N "$DIR" "$DIR/made"
  chmod u=rwX,go=rX "$DIR" "$DIR/made"

  swap_back
  rm -rf "$DIR/new"
  mkdir "$DIR/new"
  fetch SHA256SUMS
  has_sum "$3" "$DIR/new/SHA256SUMS" || stop "SHA256SUMS is not the list you were given."
  for part in node bob.tgz llama-server model.gguf bob.yaml grant.json oauth-client.json; do
    take "$part"
  done
  for part in node bob.tgz llama-server model.gguf; do open_to_read "$(at "$part")"; done
  mkdir "$DIR/new/bob"
  tar -xzf "$(at bob.tgz)" -C "$DIR/new/bob" --strip-components 1 --no-same-owner
  chmod -R u=rwX,go=rX "$DIR/new/bob"
  names_ours "$(at node)" "$DIR/new/bob" <"$DIR/new/bob.yaml" ||
    stop "in bob.yaml, private_answers.server has to name $DIR/llama-server and $DIR/model.gguf. $AS_BEFORE"
  fetch key.pub
  head -n 1 "$DIR/new/key.pub" >"$DIR/new/key"
  echo "This makes the account $NAME. The key that may log in:"
  ssh-keygen -lf "$DIR/new/key"
  printf 'Does your own computer show the same SHA256 for its key? [y/n] '
  read -r answer || answer=
  [ "$answer" = y ] || stop "$AS_BEFORE"

  # sshd's rule: tried first in a copy of the configuration, in the place that it will have.
  cp -RL "$SSHD.d" "$DIR/new/sshd_config.d"
  sed "s|[^[:space:]\"=]*sshd_config\.d|$DIR/new/sshd_config.d|g" "$SSHD" >"$DIR/new/config"
  echo "Match User $NAME$BREAK$VALUES" >"$DIR/new/sshd_config.d/${RULE##*/}"
  { rule_first "$DIR/new/sshd_config.d" && rule_holds "$DIR/new/config"; } ||
    stop "sshd would not take the rule first and whole, because of $SSHD or a file in $SSHD.d. $AS_BEFORE"

  # Up to here the account, its home and the live rule for sshd are as before; $DIR with the staged
  # files is there already. The programs and the login rule come before the account.
  mark=$(made account) || stop "the record in $DIR cannot be read. $AS_BEFORE"
  if [ -z "$mark" ]; then
    { mark=$(uuidgen) && [ -n "$mark" ]; } || stop "macOS gives no id for the account. $AS_BEFORE"
    echo "account $mark" >>"$DIR/made"
  fi
  sum="rule $(shasum -a 256 <"$DIR/new/sshd_config.d/${RULE##*/}")"
  listed "$sum" || echo "$sum" >>"$DIR/made"
  echo "$agent" >"$DIR/new/agent"
  echo "restrict,pty $(cat "$DIR/new/key")" >"$DIR/new/keys"
  login >"$DIR/new/login"
  mkdir -p "$DIR/new/agents/$agent"
  cp "$DIR/new/bob.yaml" "$DIR/new/agents/$agent/bob.yaml"
  for part in agent keys login "agents/$agent/bob.yaml"; do open_to_read "$DIR/new/$part"; done
  for part in node bob.tgz llama-server model.gguf agent keys login; do
    [ ! -e "$DIR/new/$part" ] || mv "$DIR/new/$part" "$DIR/$part"
  done
  swap bob
  swap agents
  mv "$DIR/new/sshd_config.d/${RULE##*/}" "$RULE"

  # One command makes the account and writes into it how to know it again.
  there account || dscl . -create "/Users/$NAME" RealName "Private talk with $agent ($mark)"
  number
  dscl . -create "/Users/$NAME" PrimaryGroupID 20
  dscl . -create "/Users/$NAME" NFSHomeDirectory "$LIVE"
  dscl . -create "/Users/$NAME" UserShell /bin/sh
  dscl . -create "/Users/$NAME" Password '*'
  dscl . -create "/Users/$NAME" IsHidden 1
  if ! there home; then
    # It gets its name when it belongs to the account already.
    mkdir -m 700 "$DIR/new/home"
    chown "$NAME:staff" "$DIR/new/home"
    mv "$DIR/new/home" "$LIVE"
  fi
  chown "$NAME:staff" "$LIVE"
  chmod -N "$LIVE"
  chmod 700 "$LIVE"
  give grant.json grant.json
  give oauth-client.json .bob/host/google/oauth-client.json
  if known /Groups "$LIST" && ! there entry; then
    echo entry >>"$DIR/made"
    dseditgroup -o edit -a "$NAME" -t user "$LIST"
  fi
  rm -rf "$DIR/new"
  check
}

# Checks the installation, the account and the values that sshd uses.
check() {
  wrong=0
  must() { # a sentence, then the command that has to succeed
    sentence=$1
    shift
    # In a shell of its own: a `stop` in there is an answer, too.
    if ("$@") >/dev/null 2>&1; then echo "ok     $sentence"; else echo "WRONG  $sentence" && wrong=1; fi
  }
  only_root() {
    loose='( ! -user root -o -perm +022 -o -acl -o -type l )'
    # `find` fails for a file that is not there.
    # shellcheck disable=SC2086
    found=$(find / /Library /private /private/etc /private/etc/ssh /private/etc/ssh/sshd_config \
      "${RULE%/*}" -maxdepth 0 $loose &&
      find "$DIR" "$DIR/keys" "$DIR/login" "$RULE" $loose) && [ -z "$found" ]
  }
  # Started with /opt, /usr/local, /Volumes and /Users closed.
  alone() {
    as sandbox-exec -p '(version 1)(allow default)(deny file-read* (subpath "/opt")
      (subpath "/usr/local") (subpath "/Volumes") (subpath "/Users"))' "$DIR/$1" --version
  }
  settings() { names_ours "$DIR/node" "$DIR/bob" <"$DIR/agents/$agent/bob.yaml"; }
  home() { found=$(find "$LIVE" -maxdepth 0 -user "$NAME" -perm 700 ! -acl) && [ "$found" ]; }
  hidden() {
    said=$(dscl . -read "/Users/$NAME" IsHidden Password) &&
      ends "$said" "IsHidden: 1" && ends "$said" "Password: *"
  }
  one_key() {
    line=$(cat "$DIR/keys") || return 1
    case $line in *"$BREAK"*) return 1 ;; "restrict,pty "*) ssh-keygen -lf "$DIR/keys" ;; *) return 1 ;; esac
  }
  starts_bob() {
    as test -x "$DIR/login" && text=$(login) && printf '%s\n' "$text" | cmp -s - "$DIR/login"
  }
  number_alone() { numbers && [ "$own" ] && ! taken "$own"; }
  whole_rule() { rule_first "${RULE%/*}" && rule_holds "$SSHD"; }
  if ! ours || [ ! -s "$DIR/agent" ]; then stop "there is no account of this script."; fi
  agent=$(cat "$DIR/agent")
  must "only root can change the programs, the model, the settings, the login and the folders above" only_root
  must "node starts for the account (--version), with /opt, /usr/local, /Volumes and /Users closed" alone node
  must "llama-server starts for the account in the same way" alone llama-server
  must "the account can read the model" as test -r "$DIR/model.gguf"
  must "bob starts for the account (--version)" as "$DIR/node" "$DIR/bob/bin/bob" --version
  must "bob reads this llama-server and this model in the settings" settings
  must "the account's home belongs to it, with mode 0700 and no ACL" home
  must "the account is hidden and has no password" hidden
  must "no other account has its number" number_alone
  must "the key file has one key, and it says restrict,pty: a terminal, and no forwards" one_key
  must "the account can run the login file, and it is what this script writes" starts_bob
  must "the rule's file is the first that sshd reads, and a login from this Mac gets its nine values" whole_rule
  if known /Groups "$LIST"; then
    must "the account is in macOS's list for Remote Login" there entry
  fi
  [ "$wrong" = 0 ] ||
    stop "see WRONG above. The same setup again can repair what this script has made and knows again. The folders above and other files of sshd it leaves alone."
  echo "The key that may log in: $(ssh-keygen -lf "$DIR/keys")"
  echo "Ready: ssh $NAME@$(hostname)"
}

# Sets `left`: what can hold a grant, one to a line. That is each file in the home with the name that bob
# gives one, `policy.json`, in any letters and with any ending, and each link in the place of a folder on
# the way there: `find` does not look behind it, and bob makes none. bob's locks and its journal have other
# names. A name with a line break would look like two.
grants() {
  left=
  there home || return 0
  broken=$(find "$LIVE" -path "*$BREAK*" -iname "policy.json*") || return 1
  [ -z "$broken" ] || return 1
  left=$(find "$LIVE" -iname "policy.json*" -o -type l \
    \( -ipath "$LIVE/.bob" -o -ipath "$LIVE/.bob/host" -o -ipath "$LIVE/.bob/host/google*" \))
}
# With the account there: a failed search, a file in an unexpected place, a failed move and a failed revoke
# get a line. They stop `remove`, except with `--without-revoke`.
unrevoked() {
  [ "$mode" = --without-revoke ] || stop "$1. The account stays."
  echo "$1. Take bob's access away yourself: myaccount.google.com/connections"
}
remove() {
  mode=$1
  if ! exists "$DIR"; then
    echo "There is nothing of this script to remove."
    return
  fi
  ours || stop "$DIR is not from this script. Nothing was changed."
  only_ours
  swap_back
  gone=
  if there account; then
    number
    # From here on no key logs in: a new sign-in would leave a token that nobody revokes.
    : >"$DIR/keys"
    # A read that is under way holds a lock that the revoke needs.
    end_all pkill -U "$id"
    agent=$(cat "$DIR/agent")
    grant=$LIVE/.bob/host/google/$agent/policy.json
    grants || unrevoked "$LIVE could not be searched for a grant"
    # One name to a line. No here-document: where sh cannot write one, it leaves out the loop and goes on.
    IFS=$BREAK
    set -f
    tmp=
    known=
    for file in $left; do
      # Letter by letter the names that bob and this script give.
      if ! printf '%s\n' "${file#"$grant"}" | grep -qxE '(\.tmp|\.cut\.[0-9]+\.[0-9]+)?'; then
        unrevoked "$file could hold a grant, and that is not where bob writes the one of $agent"
      elif [ "$file" = "$grant.tmp" ]; then
        tmp=$file
      elif [ "$file" = "$grant" ]; then
        known=$file$known
      else
        known=$known$BREAK$file
      fi
    done
    # A sign-in that was killed can leave its token in the .tmp, which the revoke would remove unread.
    # So a .tmp gets a name of its own first.
    if [ "$tmp" ]; then
      cut=$grant.cut.$(date +%s).$$
      if as mv "$tmp" "$cut"; then
        known=$known$BREAK$cut
      else
        unrevoked "$tmp could not be moved, and nothing was asked of Google for it"
      fi
    fi
    # Then one file after the other is revoked, in the place of $grant, which comes first. Without
    # `--without-revoke` the first that fails stops it.
    for file in $known; do
      if [ "$file" != "$grant" ] && ! as mv "$file" "$grant"; then
        unrevoked "$file could not be moved, and nothing was asked of Google for it"
      elif ! as "$DIR/node" "$DIR/bob/bin/bob" google revoke --agent "$agent"; then
        unrevoked "the revoke or its cleanup did not finish: see bob's lines above"
      fi
    done
    unset IFS
    set +f
    # After an ordinary pass each grant that was found has been processed. With `--without-revoke`, some can
    # remain unrevoked.
    [ ! -e "${grant%/*}" ] || as rm -rf "${grant%/*}" || [ "$1" = --without-revoke ] ||
      stop "${grant%/*} cannot be removed."
    # The folder that macOS makes for each account's temporary files. Half an account has none.
    temp=$(as getconf DARWIN_USER_DIR 2>/dev/null) || temp=
    case $temp in /*/0/) echo "temp ${temp%/0/}" >>"$DIR/made" ;; esac
    if listed entry && there entry; then
      dseditgroup -o edit -d "$NAME" -t user "$LIST"
      gone="the entry for Remote Login, "
    fi
    end_all pkill -KILL -U "$id"
    dscl . -delete "/Users/$NAME"
    gone="${gone}the account $NAME, "
  elif [ "$1" != --without-revoke ]; then
    grants || stop "the account $NAME is gone, and $LIVE could not be searched for a grant. It stays."
    [ -z "$left" ] ||
      stop "the account $NAME is gone, but there can be a grant in $left. The same setup makes the account again; then try remove again. Or use --without-revoke."
  fi
  # Only now: without the rule, sshd would look for keys in the home.
  if there rule; then
    rm -f "$RULE"
    gone="${gone}its login rule, "
  fi
  if there home; then
    rm -rf "$LIVE"
    gone="${gone}its home, "
  fi
  temps=$(sed -nE 's|^temp (/var/folders/[A-Za-z0-9_+]+/[A-Za-z0-9_+]+)$|\1|p' "$DIR/made") ||
    stop "the record in $DIR cannot be read. Run remove again."
  for temp in $temps; do rm -rf "$temp" || echo "macOS keeps $temp"; done
  find "$DIR" -mindepth 1 -maxdepth 1 ! -name made -exec rm -rf {} +
  # It loses its name with the record in it, as it got it.
  old=$(mktemp -d /private/var/tmp/bob-talk.XXXXXX)
  mv "$DIR" "$old/"
  rm -rf "$old"
  echo "Removed: $gone$DIR."
}

[ "$(id -u)" = 0 ] || stop "run this with sudo."
case ${1:-}:$# in
  setup:4) setup "$2" "$3" "$4" ;;
  check:1) check ;;
  remove:1) remove "" ;;
  remove:2) case $2 in --without-revoke) remove "$2" ;; *) stop "remove knows --without-revoke only." ;; esac ;;
  *) stop "use setup <agent> <folder> <sha256>, check, or remove [--without-revoke]." ;;
esac
