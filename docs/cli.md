# The `yogurt` command

`yogurt` reads your meetings from a terminal: list them, read a summary or a transcript, and search everything that was said. It is made for the computer Yogurt runs on, reached over SSH from a phone or a laptop, where there is no window to open.

It reads the library file directly and never changes it, so most commands work whether the desktop app is open or not. The job commands use Yogurt to list models, transcribe again, write a summary again, or answer a question. When it is closed, they start it quietly without a window. That Yogurt stops by itself once it is idle.

## Set up

The command is built from this repository and needs Node 24 or later.

```sh
pnpm install
pnpm -C app cli:build
ln -s "$PWD/app/bin/yogurt.mjs" ~/.local/bin/yogurt
```

`pnpm -C app build` builds it too. Over SSH a command runs in a shell that has not read your profile, so `node` must be on that shell's `PATH` (`ssh pc 'node --version'` shows whether it is).

`yogurt` looks for your library where the desktop app keeps it (`~/.config/Yogurt` on Linux, `~/Library/Application Support/Yogurt` on a Mac, `%APPDATA%\Yogurt` on Windows). `--profile <dir>` or `YOGURT_USER_DATA` points it elsewhere. `yogurt status` shows what it found.

Open Yogurt once on this computer so the command can remember how to start it. You can also set `YOGURT_APP` to the Yogurt executable or AppImage. In a built checkout, the command can use that checkout's Electron and `out/main/index.js` instead. `YOGURT_APP` names the program only, with no extra arguments.

On Linux the job commands also work over SSH with no display or desktop session. They start a separate windowless mode, using the same profile and models. Opening the desktop app makes that windowless Yogurt step aside so the desktop app can start normally.

## Read

```sh
yogurt meetings                         # newest first, with transcript and summary details
yogurt meetings --brief                 # one line each for a long list
yogurt meetings --folder Work --since 2w --person priya
yogurt folders                          # the folder tree, with counts
yogurt show latest                      # meeting details and the summary
yogurt summary a1b2c3d4                 # just the summary, as Markdown
yogurt notes a1b2c3d4                   # just your own notes
yogurt transcript a1b2c3d4 --from 12:30 --to 20:00
yogurt export a1b2c3d4 -o meeting.md    # the same file Export Markdown gives
```

A meeting is named by its id, by the first characters of its id (at least four; lists show eight), or by `latest`. Meetings in the Trash are never shown.

`meetings` shows a small block for each meeting: its id, local date and time, recorded length and title, then folders, a few people, transcript and summary. `--brief` keeps just the first line. Long values wrap or are shortened to fit the terminal. `show` puts the same details above the meeting's text.

The transcript details include its line count, language, the speech model that made it and when it finished. They also say whether a saved recording is available to transcribe again. A summary shows the model that wrote it, when it finished, and whether you edited it since. Model names come from the catalog when known; other models show their saved ids. Older meetings can say "model not recorded" or "time not recorded". Editing a summary keeps the record of its last model run. When several speech models contributed to a transcript, their ids are saved together, separated by a comma and a space.

Waiting, stopped and failed transcriptions come from the library. When Yogurt is already open, these two commands also ask it for current transcription progress and summaries waiting, loading or being written. This check has a short time limit and never starts Yogurt. With Yogurt closed, the commands quietly use the saved library state. If an open Yogurt cannot answer, a single notice goes to standard error and the saved details still print. Summary activity is kept only while Yogurt runs; the library keeps the last saved summary and its model run.

With `--json`, every meeting has `transcript: { state, active, lines, language, model, at, recording }` and `summary: { state, model, at, edited }`, alongside `has_transcript` and `has_summary`. Times are ISO strings and unknown models, languages and times are `null`. `active` is true while a running Yogurt is working on the transcription or has it waiting; a state such as `transcribing` with `active` false means it waits for Yogurt to run again. `recording` is a boolean describing saved audio; a recording or another job may need to finish before you can transcribe again. Transcript states are `none`, `manual`, `preparing`, `queued`, `waiting-model`, `waiting-recording`, `transcribing`, `stopped`, `error` and `done`. Summary states are `none`, `done`, `waiting`, `loading` and `writing`. Live transcription details also include `ms`, `of_ms` and `active_model`; `model` and `at` always describe the saved transcript. `show --json` carries summary text in `summary_text`, your notes in `notes` when included, and transcript content in `transcript_lines` when `--transcript` or `--all` is used. The separate `summary` and `transcript` commands keep their existing output.

## Search

```sh
yogurt search why is our own serving slower than the hosted APIs
yogurt search storage bottleneck --in transcript --since 2026-10-01
```

`search` finds passages, not just meetings: it shows the lines that answer, who said them and when, and ends with the command that reads on from there. It looks in transcripts, summaries and your own notes, by the words you typed and by their meaning, so a remark is found even when it uses none of your words.

Search by meaning uses what the desktop app has already prepared (it prepares each meeting in the background) and the same small search model, run on the processor inside the command. The best passages are then read closely, a few lines at a time, to find the lines that answer; that takes a second or two. `--quick` skips the close reading, and `--words-only` searches by words alone without loading a model. When the model or the prepared library is not there, `search` says so in one line and searches by words.

## Work done by Yogurt

These use Yogurt on the same computer, signed in as the same user. They start it without a window when needed:

```sh
yogurt models                                    # speech and notes models, and which are on this computer
yogurt retranscribe latest --model small         # transcribe again with another speech model
yogurt retranscribe a1b2c3d4 --language de
yogurt summarize latest --model claude           # write the summary again with another model
yogurt summarize latest --instruction "Focus on decisions and owners"
yogurt ask what did Priya say about batching     # an answer from your meetings, with its sources
```

`--model` takes an id or an unmistakable part of a name from `yogurt models`. A speech model that is not on the computer yet is downloaded first. `retranscribe` and `summarize` wait and show progress; `--no-wait` returns at once, and Ctrl-C stops the waiting, not the work. The transcript a meeting has is kept until the new one is whole.

`status` and the reading commands never start Yogurt. `status` says whether Yogurt is open, running without a window and stopping by itself when idle, or not running. Its JSON output includes `desktop.running`, `desktop.quiet` and, when running, `desktop.pid`.

The windowless process survives the terminal or SSH session ending. It waits for connected commands and AI apps, queued or running transcriptions, summaries and downloads before quitting after two idle minutes. An interrupted re-transcription already queued resumes when Yogurt next starts. A summary rewrite or an answer may need the command run again if Yogurt quits or restarts.

A notes model server's saved key may need your desktop keychain. If that key cannot be unlocked over SSH, the command explains it: open Yogurt in your desktop session and unlock the keychain, or use a local notes model.

If Yogurt cannot be found, open it once on this computer or set `YOGURT_APP`. A slow first start can take up to a minute. Startup failures point to `<profile>/logs/main.log`.

## Scripts

Every command takes `--json` and then prints one JSON document on standard output. Progress, notices and errors go to standard error. Colour is used only on a terminal, and `--no-color` or `NO_COLOR` turns it off.

| Status | Meaning |
| --- | --- |
| 0 | done |
| 1 | it failed |
| 2 | wrong usage |
| 3 | no such meeting, or nothing there |
| 4 | Yogurt could not be found or started |
| 5 | busy or not possible right now |

`yogurt help` lists the commands, and `yogurt help <command>` every option of one.
