#!/bin/sh
# Connects this machine to Overlook, with claude-tracker, which it installs if it isn't here:
#
#   curl -fsSL https://overlook.technology/connect | sh -s -- <key id>
#
# Overlook serves this file as it stands in https://github.com/Xaxis/claude-tracker. It says what it
# will do and asks first. It uses no sudo, and installs nothing but claude-tracker. All of it is one
# function, called on the last line, so a download cut short runs nothing. POSIX sh: dash, and the
# bash 3.2 of macOS.

overlook_connect() {
  set -u
  # The keys a release is signed with: those in release-keys.json, which a test holds this to.
  KEYS=''
  from=https://github.com/Xaxis/claude-tracker
  key=${1-}
  dir=${HOME-}/claude-tracker
  bin=${HOME-}/.local/bin/claude-tracker
  part=$dir.connect-part
  unfinished=$dir/.git/connect-unfinished   # there until the install is whole, so a second run goes on with it
  data=${CLAUDE_TRACKER_DIR:-${HOME-}/.claude/tracker}
  left='' resume='' other=''

  say() { printf '%s\n' "$@"; }
  stop() { printf '\n' >&2; printf '%s\n' "$@" >&2; exit 1; }
  short() { case $1 in "$HOME"/*) printf '~%s' "${1#"$HOME"}" ;; *) printf '%s' "$1" ;; esac; }
  quiet() { "$@" </dev/null >/dev/null 2>&1; }

  # Where a link leads, by hand: readlink -f is not on every Mac.
  real() {
    f=$1
    while [ -L "$f" ]; do
      to=$(readlink "$f")
      case $to in /*) f=$to ;; *) f=${f%/*}/$to ;; esac
    done
    printf '%s' "$f"
  }
  # The folder of the claude-tracker a command or file belongs to; fails when it is something else.
  tracker_of() {
    f=$(real "$1")
    case $f in */bin/cli.js) f=${f%/bin/cli.js} ;; *) return 1 ;; esac
    [ -f "$f/bin/cli.js" ] && [ -f "$f/src/service.js" ] && (cd "$f" && pwd -P)
  }
  # The one on this machine: by its command, where this puts it, or what its service runs.
  find_tracker() {
    unit=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/claude-tracker.service
    plist=$HOME/Library/LaunchAgents/local.claude-tracker.plist
    for c in "$(command -v claude-tracker)" "$bin" "$dir/bin/cli.js" \
      "$( [ -f "$unit" ] && sed -n 's/^ExecStart=.* "\(.*\/bin\/cli\.js\)".*/\1/p' "$unit")" \
      "$( [ -f "$plist" ] && sed -n 's/.*<string>\(.*\/bin\/cli\.js\)<\/string>.*/\1/p' "$plist")"; do
      [ -n "$c" ] && tracker_of "$c" && return 0
    done
    return 1
  }

  # What to run for what is missing, on this system.
  how() {
    what=$1
    case $os in
      Darwin)
        case $what in
          git) say '    xcode-select --install' ;;
          *) if quiet command -v brew; then say "    brew install $what"; elif [ "$what" = node ]; then say '    the macOS installer from https://nodejs.org/en/download'; else say "    Homebrew first, from https://brew.sh, then: brew install $what"; fi ;;
        esac ;;
      *)
        if quiet command -v apt-get; then
          if [ "$what" = node ]; then say '    curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -' '    sudo apt-get install -y nodejs'; else say "    sudo apt-get install -y $what"; fi
        elif quiet command -v dnf; then
          if [ "$what" = node ]; then say '    curl -fsSL https://rpm.nodesource.com/setup_24.x | sudo bash -' '    sudo dnf install -y nodejs'; else say "    sudo dnf install -y $what"; fi
        elif quiet command -v pacman; then
          if [ "$what" = node ]; then say '    sudo pacman -S nodejs'; else say "    sudo pacman -S $what"; fi
        elif [ "$what" = node ]; then say '    see https://nodejs.org/en/download for this system'
        else say "    install $what with this system's own package manager"; fi ;;
    esac
  }

  # Half way: what there is now, and the way back or on.
  broke() {
    trap '' INT TERM HUP
    rm -rf "$part"
    say '' "✗ $1" >&2
    if [ -z "$left" ]; then say '  Nothing was left on this machine.' >&2; exit 1; fi
    say '' "  What is here now: $left." '  The same line again goes on from there. To undo it instead:' '' >&2
    case $left in *service*) say "    node $(short "$dir")/bin/cli.js service uninstall" >&2 ;; esac
    say "    rm -rf $(short "$bin") $(short "$dir")" >&2
    [ -n "$had_data" ] || [ ! -d "$data" ] || say "    rm -rf $(short "$data")" >&2
    exit 1
  }

  # --- before anything is changed ---------------------------------------------------------------

  case $key in *[!A-Za-z0-9_-]*) key='' ;; esac
  [ "${#key}" -eq 43 ] || stop 'That line is not whole: it ends with the id of a key, 43 letters and digits.' 'Copy it again from Settings → Machines in Overlook. Nothing was done here.'
  [ -d "${HOME-}" ] || stop 'This needs your home folder, and $HOME does not say where it is. Nothing was done here.'
  [ -z "${SUDO_USER-}" ] || stop 'Run it as yourself, without sudo: your sessions are yours, not root'\''s. Nothing was done here.'
  [ -z "${CLAUDECODE-}" ] || stop 'This is for you to run at a terminal of your own, not for an agent. Nothing was done here.'
  (: </dev/tty) 2>/dev/null || stop 'This asks you before it does anything, so run it at a terminal. Nothing was done here.'
  os=$(uname -s)
  had_data=''; [ ! -d "$data" ] || had_data=1

  if here=$(find_tracker); then
    if [ -f "$unfinished" ] && [ "$here" = "$(cd "$dir" && pwd -P)" ]; then resume=1; here=''; fi
  else
    here=''
    other=$(command -v claude-tracker) || other=''
  fi

  if [ -n "$here" ]; then
    quiet command -v node || stop "claude-tracker is here, at $(short "$here"), but node is not on your PATH. Nothing was changed."
    [ -f "$here/src/link-client.js" ] || stop "claude-tracker is here already, at $(short "$here"), from before it could connect to Overlook." \
      'Nothing was changed. Update it, then run the same line again:' '' "    git -C $(short "$here") pull" "    node $(short "$here")/bin/cli.js service install"
    say "claude-tracker is on this machine already, at $(short "$here"). Nothing is installed or changed."
    node "$here/bin/cli.js" link "$@"
    exit
  fi

  [ -z "$other" ] || stop "There is another program called claude-tracker here, at $other, which is not the one Overlook uses." 'Remove or rename it, then run the same line again. Nothing was changed.'
  if [ -z "$resume" ]; then
    for f in "$dir" "$bin"; do
      if [ -e "$f" ] || [ -L "$f" ]; then stop "$(short "$f") is there already and is not this claude-tracker. Move it away, then run the same line again." 'Nothing was changed.'; fi
    done
  fi

  missing=''
  # A Mac without its developer tools has a git that only asks to install them.
  if ! quiet command -v git || { [ "$os" = Darwin ] && [ "$(command -v git)" = /usr/bin/git ] && ! quiet xcode-select -p; }; then missing="$missing git"; fi
  old=''
  if ! quiet command -v node; then missing="$missing node"
  elif ! quiet node -e 'const [a, b] = process.versions.node.split(".").map(Number); if (a < 22 || (a === 22 && b < 5)) process.exit(1); require("node:sqlite")'; then missing="$missing node"; old=$(node -v </dev/null 2>/dev/null); fi
  quiet command -v tmux || missing="$missing tmux"
  if [ -n "$missing" ]; then
    say '' 'claude-tracker needs something this machine does not have yet:' '' >&2
    for m in $missing; do
      case $m in
        git) say '  git, to get it and keep it up to date:' ;;
        node) if [ -n "$old" ]; then say "  Node.js 22.13 or newer. This one is $old:"; else say '  Node.js 22.13 or newer, which it runs on:'; fi ;;
        tmux) say '  tmux, which sessions have to run in to be answered from Overlook:' ;;
      esac >&2
      how "$m" >&2
      say '' >&2
    done
    say 'Run that, then the same line again. Nothing was changed.' >&2
    exit 1
  fi

  if [ "$os" = Darwin ]; then
    runs='a launchd agent'
    quiet launchctl print "gui/$(id -u)" || stop 'It runs in the background from login, and nobody is logged in at this Mac'\''s own screen.' 'Log in there, then run the same line again. Nothing was changed.'
  else
    runs='a systemd user service'
    quiet systemctl --user show-environment || stop 'It runs in the background as a systemd user service, and there is none to ask here. Nothing was changed.' '' \
      '  In WSL: put these two lines in /etc/wsl.conf, run "wsl --shutdown" in Windows, and open it again:' '    [boot]' '    systemd=true' \
      '  After su or sudo: log in as yourself instead, over ssh or at the screen.' \
      '  In a container, or a system without systemd: install it by hand and keep it running yourself:' \
      "    $from#install" '    claude-tracker serve --no-tui' "    claude-tracker link $key"
  fi

  # --- asked once -------------------------------------------------------------------------------

  port=$(node -e '
    const net = require("node:net");
    const first = Number(process.argv[1]);
    const look = (p) => { const s = net.createServer(); s.once("error", () => (p < first + 20 ? look(p + 1) : process.exit(1))); s.listen(p, "127.0.0.1", () => s.close(() => console.log(p))); };
    look(first);' "${CLAUDE_TRACKER_PORT:-4785}" </dev/null) || stop 'No port is free for it from 4785 on. Nothing was changed.'

  say '' 'This connects this machine to Overlook. What shows your sessions there is claude-tracker, which' 'is not on this machine yet. If you say yes, this will:' ''
  if [ -n "$resume" ]; then say "  1. go on with the claude-tracker an earlier try left in $(short "$dir")"; else say "  1. get claude-tracker from $from" "     into $(short "$dir")"; fi
  say "  2. put its command, claude-tracker, in $(short "${bin%/*}")" \
    "  3. keep it running in the background from login, as $runs." \
    "     It reads what your coding agents keep here, and shows it at http://127.0.0.1:$port," '     which only this machine can open' \
    '  4. ask you about connecting to Overlook. Nothing about your sessions is sent before you say yes there' '' \
    'It uses no sudo and installs nothing else. How to remove it is said at the end.' ''
  printf 'Go ahead? [y/N] '
  answer=''
  read -r answer </dev/tty || say ''
  case $answer in [Yy] | [Yy][Ee][Ss]) ;; *) stop 'Nothing was done.' ;; esac

  # --- installing ------------------------------------------------------------------------------

  trap 'broke "It was stopped."' INT TERM HUP
  if [ -z "$resume" ]; then
    say '' 'Getting claude-tracker…'
    rm -rf "$part"
    GIT_TERMINAL_PROMPT=0 git clone -q --no-checkout "$from" "$part" </dev/null || broke 'claude-tracker could not be fetched.'
    # The newest on main; or, once releases are signed, the newest of those: checked before anything of it runs.
    at=$(node -e '
      const { execFileSync } = require("node:child_process"), crypto = require("node:crypto");
      const [dir, own] = process.argv.slice(1);
      const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      const head = git("rev-parse", "HEAD");
      const keys = (own ? own.split(" ") : JSON.parse(git("show", "HEAD:release-keys.json")).keys).map((k) => crypto.createPublicKey({ key: Buffer.from(k, "base64"), format: "der", type: "spki" }));
      if (!keys.length) { console.log(head); process.exit(); }
      git("fetch", "-q", "origin", "+refs/tags/release/*:refs/releases/*");
      const onMain = new Set(git("rev-list", head).split("\n"));
      const good = git("for-each-ref", "refs/releases", "--format=%(refname:lstrip=2)%00%(*objectname)%00%(contents)%00%01").split("\x01").map((t) => t.trim().split("\0")).filter(([name, commit, text]) => {
        const m = /^claude-tracker release ([1-9]\d{0,8})\ncommit ([0-9a-f]{40}|[0-9a-f]{64})\nsignature ([A-Za-z0-9+/]{86}==)\s*$/.exec(text ?? "");
        return m && m[1] === name && m[2] === commit && onMain.has(commit)
          && keys.some((k) => k.asymmetricKeyType === "ed25519" && crypto.verify(null, Buffer.from(`claude-tracker release ${m[1]}\ncommit ${m[2]}\n`), k, Buffer.from(m[3], "base64")));
      }).sort((a, b) => b[0] - a[0])[0];
      if (!good) process.exit(1);
      console.log(good[1]);' "$part" "$KEYS" </dev/null 2>/dev/null) || broke 'What was fetched has no release signed by its owner, so none of it was run.'
    git -C "$part" reset -q --hard "$at" </dev/null && : >"$part/.git/connect-unfinished" && mv "$part" "$dir" || broke 'claude-tracker could not be put in place.'
  fi
  left=$(short "$dir")
  mkdir -p "${bin%/*}" && { [ -L "$bin" ] || ln -s "$dir/bin/cli.js" "$bin"; } || broke "Its command could not be put in $(short "${bin%/*}")."
  left="$left, its command in $(short "${bin%/*}")"
  say 'Starting it…'
  left="$left, and its service"
  node "$dir/bin/cli.js" service install --port "$port" </dev/null || broke 'Its service could not be started.'
  node -e '
    const fs = require("node:fs"), [data] = process.argv.slice(1), end = Date.now() + 120000;
    (async () => {
      while (Date.now() < end) {
        try { const { port } = JSON.parse(fs.readFileSync(`${data}/server.json`, "utf8")); if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) process.exit(0); } catch {}
        await new Promise((r) => setTimeout(r, 300));
      }
      process.exit(1);
    })();' "$data" </dev/null || broke "It was started and does not answer. What it said is in $(short "$data")/service.log."
  rm -f "$unfinished"

  # --- connecting: claude-tracker's own part ------------------------------------------------------

  trap : INT   # Ctrl-C there is a no to connecting; what is installed is still told of
  name=claude-tracker on_path=1
  case ":$PATH:" in *":${bin%/*}:"*) ;; *) name=$(short "$bin") on_path='' ;; esac
  node "$dir/bin/cli.js" link "$@"
  linked=$?
  trap - INT TERM HUP
  say ''
  [ "$linked" -eq 0 ] || say 'claude-tracker is installed and running here, and this machine is not connected to Overlook.' 'To try again, run the line from Overlook again.' ''
  if [ -z "$on_path" ]; then
    case ${SHELL-} in */zsh) rc='~/.zshrc' ;; */bash) rc='~/.bashrc' ;; *) rc='~/.profile' ;; esac
    say "Your terminal does not look for commands in ${name%/*} yet. To type just claude-tracker:" "  echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> $rc" ''
  fi
  if [ "$os" != Darwin ] && [ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null </dev/null)" = no ]; then
    say 'It stops when you log out of this machine, and starts when you log in. To keep it running:' '  loginctl enable-linger' ''
  fi
  say 'It does not update itself. To have it do so:' "  $name update on" ''
  say 'To remove all of it:' "  $name unlink" "  $name service uninstall" "  rm -rf $(short "$bin") $(short "$dir") $(short "$data")"
  exit "$linked"
}

overlook_connect "$@"
