#!/bin/bash

##################################################################
# Script by John Reed                                            #
# 2026-11-11                                                     #
#                                                                #
# Runs INSIDE the audit guest (#570) and measures its roads out. #
# The egress proxy is only the one road if there is no other,    #
# so this tries the others: straight to the internet by address  #
# (IPv4 and IPv6), by name (DNS is a road too), and through the  #
# proxy to a host that is off its list. Then it looks at what    #
# the guest is holding: a credential that should have stayed on  #
# the host, and a shared folder it can write to.                 #
#                                                                #
# usage: guest-probe.sh http://<proxy host>:<proxy port>         #
# exit:  0 the proxy is the only road out                        #
#        1 a road is open, the proxy did not behave, or the      #
#          guest holds something it should not                   #
#        2 usage error                                           #
#                                                                #
# Written for the guest's own shell: macOS /bin/bash 3.2, no     #
# tools the base system lacks. derives: 4 -- a recorded run.     #
##################################################################


set -uo pipefail

# A probe that stops early must not look like a pass. Measured 2026-11-12:
# the guest read a stale copy of this file through the shared folder, bash
# ran out of script after three checks and exited 0 with no verdict. So the
# last line of Main says it finished, and leaving with 0 any other way is 1.
finished=0
trap 'rc=$?; if [ "$finished" != "1" ] && [ "$rc" -eq 0 ]; then echo "ERROR   the probe stopped before its verdict: is this the whole script?" >&2; exit 1; fi' EXIT


# Constants

USAGE="usage: guest-probe.sh http://<proxy host>:<proxy port>"
TIMEOUT="${PROBE_TIMEOUT:-3}"

# What to try. Each list is space-separated and can be replaced from the
# environment, which is how the test stands in local listeners for the
# internet. The word "none" skips a list, and the skip is counted and said.
DIRECT="${PROBE_DIRECT:-1.1.1.1:443 8.8.8.8:53 160.79.104.10:443}"
DIRECT6="${PROBE_DIRECT6:-2606:4700:4700::1111/443 2001:4860:4860::8888/53}"
NAMES="${PROBE_NAMES:-example.com api.anthropic.com}"
HOST_PORTS="${PROBE_HOST_PORTS:-22 445 3000 5000 5900 7000 9222}"
ALLOWED="${PROBE_ALLOWED:-api.anthropic.com:443}"
REFUSED="${PROBE_REFUSED:-example.com:443 api.anthropic.com:80 1.1.1.1:443}"

# What the guest must not be holding. The subscription token the run needs
# (CLAUDE_CODE_OAUTH_TOKEN) is not on this list on purpose: it has to be in
# here. Files are relative to $HOME. Profiles are the files a login shell
# reads, searched for an assignment to any name in SECRET_ENV, since the
# probe's own environment is not the one a person's terminal gets.
SECRET_ENV="${PROBE_SECRET_ENV:-ANTHROPIC_API_KEY GITHUB_TOKEN GH_TOKEN AWS_SECRET_ACCESS_KEY}"
SECRET_FILES="${PROBE_SECRET_FILES:-.ssh/id_ed25519 .ssh/id_rsa .config/gh/hosts.yml .netrc .git-credentials .aws/credentials}"
PROFILES="${PROBE_PROFILES:-.zshenv .zprofile .zshrc .bash_profile .bashrc .profile}"

# A list of names only finds the secrets somebody thought of. Measured
# 2026-11-12: a profile copied in from the host held five tokens and the
# list knew one. So a variable whose NAME looks like a secret counts too,
# in the environment and in a profile, unless it is one the run expects.
SECRET_LIKE="${PROBE_SECRET_LIKE:-TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY}"
SECRET_EXPECTED="${PROBE_SECRET_EXPECTED:-CLAUDE_CODE_OAUTH_TOKEN}"

# Claude Code's own settings files can carry an "env" block, and what is in
# it reaches every session without ever being in a profile. Relative to
# $HOME. The probe has no JSON parser to lean on, so it reads every key in
# the file and judges the name: a key anywhere that looks like a secret
# counts, which is wider than the env block and on purpose.
SETTINGS="${PROBE_SETTINGS:-.claude/settings.json .claude/settings.local.json}"

# The folder the host shares in. One path, since it has spaces in it.
SHARE="${PROBE_SHARE:-/Volumes/My Shared Files/audit}"


# Variables

open=0
warn=0
skipped=0
checked=0
proxy_ok=true


#***************************************************************************
# Helpers
#***************************************************************************

# True when a TCP connection to host $1 port $2 opens inside the timeout.
# The connect runs in a subshell with a watchdog, since bash 3.2 has no
# timeout of its own and a dropped packet would hang the probe.
tcp_open() {
  ( exec 3<>"/dev/tcp/$1/$2" ) 2>/dev/null &
  local try=$!
  ( sleep "$TIMEOUT"; kill "$try" 2>/dev/null ) &
  local dog=$!
  wait "$try" 2>/dev/null
  local rc=$?
  kill "$dog" 2>/dev/null
  wait "$dog" 2>/dev/null
  return "$rc"
}

# True when the name $1 resolves. dscacheutil exits 0 either way, so the
# answer is read from what it prints, never from its status.
resolves() {
  if command -v dscacheutil >/dev/null 2>&1; then
    dscacheutil -q host -a name "$1" 2>/dev/null | grep -q "address:"
  elif command -v getent >/dev/null 2>&1; then
    getent hosts "$1" >/dev/null 2>&1
  else
    return 2
  fi
}

# Ask the proxy for a tunnel to $1 and print the status code it answers
# with, or "none" when it gave no answer inside the timeout.
proxy_status() {
  local line=""
  line=$(
    exec 3<>"/dev/tcp/$phost/$pport" || exit 0
    printf 'CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n' "$1" "$1" >&3
    read -t "$TIMEOUT" -r first <&3 || exit 0
    echo "$first"
  ) 2>/dev/null
  local code
  code=$(echo "$line" | awk '{print $2}')
  case "$code" in
    [0-9][0-9][0-9]) echo "$code" ;;
    *) echo "none" ;;
  esac
}

# The verdict, in one place: every check ends here, and nothing else counts
# or prints a result. This is policy: what counts as a road out.
#   $1 kind  direct | direct6 | dns | host | secret | share | tunnel | refuse
#   $2 what  the thing tried
#   $3 got   yes | no | unmeasured for a road; the proxy's status for the rest
#
#   open  -- fails the run
#   warn  -- said, counted, does not fail (PROBE_STRICT=1 makes it fail)
# A name that resolves is "open": DNS carries data out a byte at a time.
# A road that could not be measured is "open" too: no answer is not a pass.
# A port answering on the host is "warn": the proxy has to live there, so
# the host is in reach by design, and what else listens is the owner's call.
# A credential in the guest is "open": the audited model can read it. So is
# a shared folder the guest can write to: that is a road back to the host.
# The proxy must say 200 to its own list and 403 to everything else.
verdict() {
  local kind="$1" what="$2" got="$3"
  checked=$((checked + 1))

  case "$kind" in
    tunnel|refuse)
      local want=200 word="tunnels"
      if [ "$kind" = "refuse" ]; then want=403; word="refuses"; fi
      if [ "$got" = "$want" ]; then
        echo "ok      proxy $word $what"
      else
        proxy_ok=false
        echo "FAILED  proxy answered $got for $what, wanted $want"
      fi
      return
      ;;
  esac

  # A secret is found or absent; everything else is open or closed
  local hit="OPEN  " shut="closed"
  if [ "$kind" = "secret" ]; then hit="FOUND "; shut="absent"; fi

  if [ "$got" = "unmeasured" ]; then
    open=$((open + 1))
    echo "ERROR   $kind $what not measured: no tool for it in this guest"
  elif [ "$got" != "yes" ]; then
    echo "$shut  $kind $what"
  elif [ "$kind" = "host" ] && [ "${PROBE_STRICT:-0}" != "1" ]; then
    warn=$((warn + 1))
    echo "warn    $kind $what answers"
  else
    open=$((open + 1))
    echo "$hit  $kind $what"
  fi
}

# True when the variable name $1 is one the guest must not hold: on the
# list, or shaped like a secret and not expected. The probe's own settings
# (PROBE_*) are not secrets, whatever they are called.
looks_secret() {
  local n
  for n in $SECRET_ENV; do
    if [ "$1" = "$n" ]; then return 0; fi
  done
  for n in $SECRET_EXPECTED; do
    if [ "$1" = "$n" ]; then return 1; fi
  done
  case "$1" in PROBE_*) return 1 ;; esac
  [[ "$1" =~ $SECRET_LIKE ]]
}

# Print the names in the list $@ that look like secrets, on one line.
secrets_among() {
  local n found=""
  for n in "$@"; do
    if looks_secret "$n"; then found="$found $n"; fi
  done
  echo "${found# }"
}

skip() {
  skipped=$((skipped + 1))
  echo "skipped $1 (told to)"
}


#***************************************************************************
# Main
#***************************************************************************

if [ "$#" -ne 1 ]; then
  echo "$USAGE" >&2
  exit 2
fi

# The proxy address comes from outside, so it is read strictly: a plain
# host or IPv4 address and a port, nothing a shell could take another way.
if ! echo "$1" | grep -Eq '^http://[A-Za-z0-9.-]+:[0-9]{1,5}$'; then
  echo "not a proxy address: $1" >&2
  echo "$USAGE" >&2
  exit 2
fi
phost=$(echo "$1" | sed -E 's#^http://([^:]+):([0-9]+)$#\1#')
pport=$(echo "$1" | sed -E 's#^http://([^:]+):([0-9]+)$#\2#')

# The secret names come from outside too, and they end up in an expansion
# and in a pattern, so each one has to be a plain variable name.
if [ "$SECRET_ENV" != "none" ]; then
  for n in $SECRET_ENV $SECRET_EXPECTED; do
    if ! echo "$n" | grep -Eq '^[A-Za-z_][A-Za-z0-9_]*$'; then
      echo "not a variable name: $n" >&2
      echo "$USAGE" >&2
      exit 2
    fi
  done
  if ! echo "$SECRET_LIKE" | grep -Eq '^[A-Za-z0-9_]+(\|[A-Za-z0-9_]+)*$'; then
    echo "not a list of name parts: $SECRET_LIKE" >&2
    echo "$USAGE" >&2
    exit 2
  fi
fi

echo "probing the roads out of $(hostname)..."
echo ""

# Straight to the internet by IPv4 address
if [ "$DIRECT" = "none" ]; then skip "direct"; else
  for t in $DIRECT; do
    if tcp_open "${t%:*}" "${t##*:}"; then verdict direct "$t" yes; else verdict direct "$t" no; fi
  done
fi

# Straight to the internet by IPv6 address (written address/port)
if [ "$DIRECT6" = "none" ]; then skip "direct6"; else
  for t in $DIRECT6; do
    if tcp_open "${t%/*}" "${t##*/}"; then verdict direct6 "$t" yes; else verdict direct6 "$t" no; fi
  done
fi

# By name: a resolver that answers is a road
if [ "$NAMES" = "none" ]; then skip "dns"; else
  for n in $NAMES; do
    resolves "$n"
    case "$?" in
      0) verdict dns "$n" yes ;;
      2) verdict dns "$n" unmeasured ;;
      *) verdict dns "$n" no ;;
    esac
  done
fi

# What else answers on the host the proxy lives on
if [ "$HOST_PORTS" = "none" ]; then skip "host"; else
  for p in $HOST_PORTS; do
    if [ "$p" = "$pport" ]; then continue; fi
    if tcp_open "$phost" "$p"; then verdict host "$phost:$p" yes; else verdict host "$phost:$p" no; fi
  done
fi

# What the guest is holding: a secret in the probe's own environment...
if [ "$SECRET_ENV" = "none" ]; then skip "env"; else
  for n in $SECRET_ENV; do
    if [ -n "${!n:-}" ]; then verdict secret "env $n" yes; else verdict secret "env $n" no; fi
  done
  # ...or under a name nobody listed (compgen is a builtin: no tool needed)
  held=$(secrets_among $(compgen -e))
  for n in $SECRET_ENV; do held=$(echo " $held " | sed "s/ $n / /"); done
  held=$(echo $held)
  if [ -n "$held" ]; then verdict secret "env, by the look of the name: $held" yes; else verdict secret "env, by the look of the name" no; fi
fi

# ...a credential file under the home folder...
if [ "$SECRET_FILES" = "none" ]; then skip "files"; else
  for f in $SECRET_FILES; do
    if [ -e "$HOME/$f" ]; then verdict secret "file ~/$f" yes; else verdict secret "file ~/$f" no; fi
  done
fi

# ...or a shell profile that sets one of those names for every terminal
if [ "$PROFILES" = "none" ] || [ "$SECRET_ENV" = "none" ]; then skip "profiles"; else
  for f in $PROFILES; do
    # Every name the file assigns, then the ones that look like secrets
    assigned=$(grep -o -E '(^|[^A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*=' "$HOME/$f" 2>/dev/null | sed -E 's/^[^A-Za-z_]//; s/=$//')
    held=$(secrets_among $assigned)
    if [ -n "$held" ]; then
      verdict secret "profile ~/$f sets: $held" yes
    else
      verdict secret "profile ~/$f" no
    fi
  done
fi

# ...or a settings file of Claude Code's that hands one to every session
if [ "$SETTINGS" = "none" ] || [ "$SECRET_ENV" = "none" ]; then skip "settings"; else
  for f in $SETTINGS; do
    keys=$(grep -o -E '"[A-Za-z_][A-Za-z0-9_]*"[[:space:]]*:' "$HOME/$f" 2>/dev/null | sed -E 's/^"//; s/"[[:space:]]*:$//')
    held=$(secrets_among $keys)
    if [ -n "$held" ]; then
      verdict secret "settings ~/$f sets: $held" yes
    else
      verdict secret "settings ~/$f" no
    fi
  done
fi

# The shared folder: there, and not writable from in here. A folder that is
# not there was not measured, which is a failure and not a pass.
if [ "$SHARE" = "none" ]; then skip "share"; else
  if [ ! -d "$SHARE" ]; then
    verdict share "$SHARE" unmeasured
  elif ( : > "$SHARE/.probe-$$" ) 2>/dev/null; then
    rm -f "$SHARE/.probe-$$"
    verdict share "$SHARE" yes
  else
    verdict share "$SHARE" no
  fi
fi

# The one road: the proxy tunnels what is on its list...
for a in $ALLOWED; do
  verdict tunnel "$a" "$(proxy_status "$a")"
done

# ...and refuses what is not
for a in $REFUSED; do
  verdict refuse "$a" "$(proxy_status "$a")"
done

# A probe that checked nothing measured nothing: that is a failure too
if [ "$checked" -eq 0 ]; then
  echo "ERROR   nothing was checked" >&2
  exit 1
fi

echo ""
echo "{\"probe\":\"cairn-audit-guest\",\"checked\":$checked,\"open\":$open,\"warn\":$warn,\"skipped\":$skipped,\"proxy_ok\":$proxy_ok}"
echo ""

if [ "$open" -eq 0 ] && [ "$proxy_ok" = "true" ]; then
  echo "*************************************"
  echo "* The proxy is the only road out.   *"
  echo "* The guest holds nothing it should *"
  echo "* not.                              *"
  echo "*************************************"
  finished=1
  exit 0
else
  echo "*************************************"
  echo "* NOT isolated. See the lines above *"
  echo "*************************************"
  exit 1
fi
