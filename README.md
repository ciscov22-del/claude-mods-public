# Seven Claude Code mods — safety rails and a memory of what's unfinished

> ## Read this first
>
> **This is a field note, not a product.** These are seven small mods I built for my own
> machine while working in Claude Code. They do what I needed them to do, on my setup.
> I'm putting them here because I think they're worth the community knowing about — not
> because I'm offering them as software.
>
> **There is no support.** No fixes, no patches, no roadmap, no replies. Issues are turned
> off on purpose. If one of these breaks on your machine, or doesn't do what you expected,
> that is yours to sort out — fork it and change it, that's what the licence is for.
>
> **Nothing here is guaranteed to work for you.** It is published AS IS, with no warranty
> of any kind. I am not responsible for what these do on your system, for anything you
> lose, or for anything anyone else does with this code. **Read the code before you run
> it.** That goes double here, because of what these mods actually touch — see
> [What these actually do to your machine](#what-these-actually-do-to-your-machine).
>
> If that isn't acceptable to you, don't install them. That's a completely reasonable call.

---

## What's in here

| Mod | What it does |
|---|---|
| **`delete-guard`** | Refuses shell commands that would delete files, and shows exactly which files and how many. Nothing gets deleted until you type `/ok-delete`. |
| **`mulligan`** | Before any command that deletes, moves, or rewrites files in place, copies those files somewhere safe first. `/mulligan` lists the copies, `/mulligan restore` puts one back. |
| **`catchup`** | Reads your `OPEN.md` into every new session, so a fresh session already knows what's unfinished instead of starting blind. |
| **`auto-effort`** | Picks the thinking effort per message — low for "open that file", high for "why is this broken" — so easy things stay cheap. |
| **`rain-check`** | When you hit a usage limit mid-thought, holds your prompt and submits it automatically once the limit resets, instead of losing it. |
| **`trimmer`** | Cleans long, noisy shell output before Claude reads it — colour codes, progress-bar redraws, repeated lines, and the long middle of huge outputs — to save tokens. The full output is kept on disk. |
| **`cache-watch`** | Warns you when the answering model quietly changes mid-session, or when a turn rewrites the whole prompt cache — two silent ways a usage limit disappears in an hour. `/cache` shows the last turn's numbers. |

Each is independent. Install only the ones you want.

## Install

In a Claude Code terminal session:

```
/plugin install delete-guard --marketplace ciscov22-del/claude-mods-public
```

Press `y` to add the marketplace, then pick a scope. Swap `delete-guard` for whichever mod
you want — `mulligan`, `catchup`, `auto-effort`, `rain-check`, `trimmer`, `cache-watch`.

**`mulligan` needs one extra step.** Its hook drives a shell script that has to be on your
PATH, and the install doesn't put it there:

```
mkdir -p ~/.local/bin
cp mulligan/bin/mulligan ~/.local/bin/mulligan
chmod +x ~/.local/bin/mulligan
```

Without that, the mod will tell you no safety copy was made — it won't fail silently.

## What these actually do to your machine

Being blunt about this, because two of them are not passive:

- **`delete-guard` intercepts and refuses shell commands.** Any `rm`, `shred`, `gio trash`,
  `find -delete`, `rsync --delete`, `git clean`/`reset --hard` touching a real file is
  refused until you type `/ok-delete`, which grants exactly one delete for five minutes.
  **This will get in your way. That is the entire point of it.** If you want an assistant
  that deletes things without asking, this mod is the wrong choice. Paths under
  `/tmp/claude-*` pass without asking. It logs every decision to
  `~/.local/state/delete-guard.log`.
- **`mulligan` copies your files.** Before a destructive command it writes copies into
  `~/.local/share/mulligan/`, which **uses disk space** — up to 2 GB per snapshot, newest
  30 kept, home folder only. It refuses to run if `HOME` is unset. It is a convenience, not
  a backup system, and it is **not** a substitute for real backups.
- **`catchup` adds text to your system prompt** every session — the live items from your
  `OPEN.md`, capped at 40. That costs tokens on every request. `/open off` stops it.
- **`auto-effort` changes the model's effort level** per message based on pattern matching on
  your text. It can guess wrong. `/effort-auto off` stops it.
- **`rain-check` holds and later auto-submits your prompt.** It will send a message on your
  behalf after a reset. `/rain-check clear` drops anything held.
- **`trimmer` changes what Claude sees from shell commands.** Outputs over 250 lines keep
  the first 100 and last 60 lines plus up to 30 error/warning lines from the middle; the
  whole output is saved to `~/.cache/trimmer/` (20 rotating files) and the note says where.
  File reads (`cat`, `grep`, `git diff`...) are only cleaned, never cut; commands that
  delete or change things are never touched. **Claude can miss something in a cut middle.**
  Put `notrim` in a command to skip it once; `/trimmer off` turns it off.
- **`cache-watch` only watches.** It shows a toast; if an executable exists at
  `~/.local/bin/claude-needs-you` it runs it too (use it to play a sound). Nothing else.

None of them send anything over the network. None of them read anything outside the paths
described above.

## If you want to change them

Fork it. They're a few hundred lines of TypeScript each, with comments explaining *why*
each odd-looking bit is there — including a couple of mistakes that cost me an evening and
are written up in the code so you don't repeat them. The licence lets you do whatever you
like with them.

Checking a mod after you edit it:

```
claude plugin validate <mod folder>
```

## Licence

MIT — see [LICENSE](LICENSE). In plain words: use it, change it, ship it, no permission
needed; and the authors carry **no warranty and no liability** for anything that happens
as a result. That isn't boilerplate here, it's the deal.
