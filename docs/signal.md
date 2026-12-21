# Names in Signal calls (Linux)

Yogurt keeps two voices apart by where the sound comes from: your microphone is you, the computer's sound is everyone else. To put names on "everyone else" in a Signal call, it reads the names Signal shows on the call screen. Signal's database is encrypted and Signal has no interface for other apps, so the call screen is the only place those names can come from.

## Turn it on

Signal only describes its window to other apps when it runs with accessibility on. Start it with:

```sh
signal-desktop --force-renderer-accessibility
# Flatpak
flatpak run org.signal.Signal --force-renderer-accessibility
```

To keep it, copy Signal's `.desktop` file to `~/.local/share/applications/` and add the flag to its `Exec=` line. A running screen reader (Orca) turns the same thing on.

Nothing changes in Yogurt's settings. Without the flag Yogurt records and transcribes the call as before, and the other side stays "Them".

## What is read

- **A call with one person:** the name under the call controls. Everything from the computer's sound is theirs.
- **A group call:** the name on each person's tile, and which tile Signal marks as talking. Lines are given to the person marked at that moment.
- Only the call screen is read. The helper cuts the call out of Signal's window before handing anything to Yogurt, so chats, contact lists and message text never leave it. A Signal window with no call gives nothing.

## Limits

- Signal does not mark who is talking on the large tile of speaker view, or in a group call with one other person. Lines spoken then are "Them" unless only one other person is in the call.
- Two people talking over each other share one sound track; the line goes to whoever Signal marks.
- Names are the ones your Signal shows (your contact names, or their profile names).
- Mac and Windows are not covered.

## Status

Written from Signal Desktop's source (the class names of its call screen: `module-calling__container`, `CallControls__CallTitle`, `module-ongoing-call__group-call-remote-participant`) and tested against trees built to match it, not against a live call. If names don't appear with the flag set, the usual causes are a Signal update renaming those classes, or Signal's window taking longer to read than the 1.5 seconds allowed. `logs/main.log` in Yogurt's data folder has lines starting `call names:` that say what was read, or why nothing was.
