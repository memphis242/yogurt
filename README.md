<div align="center"><strong>English</strong><span> · </span><a href="README.fr.md">Français</a><span> · </span><a href="README.de.md">Deutsch</a><span> · </span><a href="README.es.md">Español</a><span> · </span><a href="README.pt-BR.md">Português (Brasil)</a><span> · </span><a href="README.it.md">Italiano</a><span> · </span><a href="README.ja.md">日本語</a><span> · </span><a href="README.zh-CN.md">简体中文</a><span> · </span><a href="README.ar.md">العربية</a><span> · </span><a href="README.tr.md">Türkçe</a><span> · </span><a href="README.vi.md">Tiếng Việt</a><span> · </span><a href="README.ru.md">Русский</a><span> · </span><a href="README.uk.md">Українська</a></div>
<br />

<p align="center"><a href="https://yogurt.so?utm_source=github&utm_medium=readme&utm_campaign=yogurt"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-banner-app-dark.webp"><img src="docs/assets/readme-banner-app-light.webp" width="880" alt="Yogurt. AI meeting notes without a bot. The app showing a launch planning meeting with Ask open."></picture></a></p>

<div align="center"><strong>Yogurt</strong></div>
<div align="center">Private AI meeting notes, with no bot in your call.<br />A free, open-source alternative to Granola, Otter and Fireflies.</div>
<br />
<div align="center">
<a href="https://yogurt.so?utm_source=github&utm_medium=readme&utm_campaign=yogurt">Website</a>
<span> · </span>
<a href="https://github.com/FrigadeHQ/yogurt">GitHub</a>
</div>

## Introduction

Yogurt records your microphone and call audio, then transcribes and summarizes on your Mac, Windows or Linux computer. It also supports dictation into any input as well as naming speakers from Zoom, Teams and Google Meet.

## Why

Our conversations should be our own business. Good notes shouldn't need third-party servers or an account. That's why we built Yogurt to record, transcribe and summarize on your computer. It goes online to download models and check for updates, and when you choose to share a note.

## Meet Yogurt

https://github.com/user-attachments/assets/0d5ea4bd-7c03-4f00-9da4-a591dcf5c482

## Download

Yogurt is free for [Mac](https://github.com/FrigadeHQ/yogurt/releases/latest/download/Yogurt-mac-arm64.dmg), [Windows](https://github.com/FrigadeHQ/yogurt/releases/latest/download/Yogurt-windows-x64-setup.exe) and [Linux](https://github.com/FrigadeHQ/yogurt/releases/latest/download/Yogurt-linux-x86_64-setup.AppImage).

On a Mac you can also use [Homebrew](https://brew.sh).

```sh
brew install yogurt
```

## What it does

- **Live transcripts.** Yogurt records calls and turns speech into text as you talk.
- **Speak wherever you type.** Press a shortcut, talk, then press again. Yogurt will type your words in any app.
- **Meeting summaries.** Yogurt writes up the conversation and any notes you add.
- **Private by default.** Your audio, transcripts and AI processing stay on your computer.
- **Free and open source.** You can use Yogurt without an account.
- **Who said what.** Yogurt names speakers from Zoom, Teams and Meet on Mac, Windows and Linux.
- **Languages.** Pick any of 99 languages for meetings held in one, or Auto, which follows each side of the call in its own language and keeps up when someone switches languages mid-meeting.
- **Recording reminders.** Yogurt offers to record when a supported call starts.
- **Answers with sources.** Yogurt answers questions across meetings and links to the source.
- **Folders and search.** You can find meetings by folder, title, notes or transcript.
- **Copy and export.** You can copy notes or transcripts, or save both as Markdown.
- **Local MCP server.** When you turn this on, apps on your computer can read your notes, transcripts, saved audio and each meeting's calendar details (attendees' names and emails).
- **Automatic stop.** By default, Yogurt stops recording when it detects that your call has ended. A recording you start yourself with New note asks first instead, since it may not be a call.

## Watch the demo

https://github.com/user-attachments/assets/da16b894-beb1-491a-89e1-fd10666dc9b8

## How it works

1. **Record.** Start recording your microphone and call audio; you can add your own notes.
2. **Transcribe.** Yogurt uses whisper.cpp and, on supported Macs, Apple SpeechAnalyzer.
3. **Summarize and ask.** A local open-weight model runs through llama.cpp.

Meeting data stays local unless you share a note; Yogurt goes online for model downloads and update checks.

<details><summary>Where your meetings, recordings, settings and models are stored</summary>

- Mac uses `~/Library/Application Support/Yogurt`.
- Windows uses `%APPDATA%\Yogurt`.
- Linux uses `~/.config/Yogurt`, or `$XDG_CONFIG_HOME/Yogurt` if set.

</details>

## FAQ

<details><summary><strong>What kind of computer do I need?</strong></summary>

<br>

> A Mac with Apple silicon and macOS 14.4 or newer, a 64-bit PC with Windows 10 (version 2004) or newer, or a 64-bit Linux computer with Ubuntu 22.04 or newer. Each needs at least 8 GB of memory. On a computer too slow to transcribe live, Yogurt transcribes each meeting right after it ends. On Windows and Linux, you connect your calendar with a private calendar link.

</details>

<details><summary><strong>Why does Windows say it protected my PC?</strong></summary>

<br>

> Windows shows that blue warning for an installer that few people have run yet, and each new version of Yogurt starts out as one. The installer is signed by Frigade Inc. Click **More info**, check that the publisher is Frigade Inc., then click **Run anyway**.

</details>

<details><summary><strong>Does Yogurt join my meetings?</strong></summary>

<br>

> No. Yogurt records your microphone and the sound playing on your computer. No bot joins the call, so let the other people on the call know you’re recording.

</details>

<details><summary><strong>Are recordings saved?</strong></summary>

<br>

> Audio is saved by default, and you can turn this off for future meetings in Settings.

</details>

<details><summary><strong>Is Yogurt free?</strong></summary>

<br>

> Yes. Yogurt is free and open source under the MIT license. No account is needed.

</details>

<details><summary><strong>Does Yogurt work offline?</strong></summary>

<br>

> Yes. After a one-time download of the AI models, transcription and summaries run locally on your computer.

</details>

<details><summary><strong>Does Yogurt train AI on my meetings? Can anyone at Yogurt read them?</strong></summary>

<br>

> No. Your recordings, transcripts and notes stay on your computer, and the AI models run there too, so they don't learn from your meetings. Nobody at Yogurt can read them. The one thing that can reach us is a share link you choose to create. That copy is encrypted on your computer first, and the key never reaches our server. Yogurt also goes online to download its models, check for updates, read your calendar link if you add one, and fetch your Granola notes if you connect Granola.

</details>

<details><summary><strong>Is Yogurt safe for confidential meetings?</strong></summary>

<br>

> Yogurt keeps your meetings on your computer. Audio is never uploaded, and transcription and summaries run offline. Nothing from a meeting reaches us unless you create a share link for it. That makes it a good fit for client calls, therapy sessions, legal work and board meetings where audio can't go to a cloud service. You can also turn off saving audio in **Settings**, and Yogurt is open source, so anyone can check what it does. Let people know before you record them, and get their consent where the law requires it. Share links aren't the place for patient records or other regulated information.

</details>

<details><summary><strong>How much memory do I need?</strong></summary>

<br>

> At least 8 GB. Yogurt checks your computer during setup and picks the best transcription and notes models it can run well. With 16 GB or more, Yogurt can usually run a larger notes model that writes better notes. You don’t need a graphics card: without one, Yogurt runs on the processor.

</details>

<details><summary><strong>Can I turn an existing recording into notes?</strong></summary>

<br>

> Yes. Use **Upload a file** to add an MP3, M4A or WAV recording. Yogurt transcribes it on your computer and writes notes, the same as for a live meeting.

</details>

<details><summary><strong>Can I ask questions across all my meetings?</strong></summary>

<br>

> Yes. Use **Ask** to ask about one meeting, a folder, or all your meetings at once, for example "what did we decide about pricing?". Answers point to the meetings they came from, and everything runs on your computer.

</details>

<details><summary><strong>How accurate is it compared to cloud transcription?</strong></summary>

<br>

> Yogurt uses NVIDIA's Parakeet for English and 24 other European languages, and Whisper for every other language, so accuracy is close to cloud transcription. Computers too slow for Parakeet get a smaller Whisper model, which makes more mistakes, especially outside English. You can add names and words to a custom vocabulary so they're spelled right.

</details>

<details><summary><strong>How much does setup download?</strong></summary>

<br>

> It depends on your computer. Yogurt sets up transcription first, then downloads the notes models selected for your computer. Recording works once setup finishes, and notes and questions work offline once the notes model is in.

</details>

<details><summary><strong>How do I connect my assistant app?</strong></summary>

<br>

> In **Settings → AI apps**, turn on access, copy the helper command, and add it as a local MCP server in your assistant app. Access is off by default. The app can read your meetings (including their calendar details: the event, and attendees' names and emails), notes and transcripts. It can only make changes (filing, renaming, notes, recording) if you also turn on **Let AI apps make changes**, which is off by default. It may send what it reads to its own online model. Turn access off in Yogurt to stop further reads. Each meeting comes with a `yogurt://meeting/<id>` link the app can give you: clicking it opens that meeting in Yogurt.

</details>

<details><summary><strong>Can other apps read my notes through MCP?</strong></summary>

<br>

> Access is off until you enable it in **Settings → AI apps**. Apps get read access to meetings (with their calendar event and attendees' names and emails), notes and transcripts, and can make changes only with the separate **Let AI apps make changes** switch, which is off by default. Mac and Linux use a socket in your profile folder with `0600` permissions, so only your user account can open it. Windows uses a named pipe with a new random name each launch, stored only in your profile folder. There is no per-app token, so any app running under your account can read while access is on. Settings shows connected apps by their self-reported names.

</details>

<details><summary><strong>Which AI models does Yogurt use?</strong></summary>

<br>

> Transcription uses Parakeet TDT 0.6B v3 (NVIDIA, CC BY 4.0) for the 25 languages it covers and Whisper for the rest, both through whisper.cpp; Whisper is large-v3-turbo or a smaller model depending on your computer. On supported Macs, Apple SpeechAnalyzer supplies live words while Parakeet or Whisper produces the saved transcript. After a meeting, the other side's speakers are told apart by voice with TitaNet Large (NVIDIA, CC BY 4.0) through sherpa-onnx and ONNX Runtime. Summaries and answers use a local open-weight model from the Gemma 4, gpt-oss or Qwen3 families, chosen for your hardware and run through llama.cpp. The app uses Electron and needs no account.

</details>

<details><summary><strong>Which languages does Yogurt support?</strong></summary>

<br>

> **Spoken language** is English only by default. For other languages, pick **Other language** in **Settings → Recording & notes → Language**, or from the **English** menu under a note before or during recording. It starts on **Auto**, which hears the language for you; if your meetings are all in one language, pick it from the list of 99 instead. A language you pick is never guessed, so no line comes out in a language that was misheard.
>
> On Auto, you and the other side of the call can each speak your own language, and Yogurt follows along when someone switches languages mid-meeting. Summaries follow the meeting’s main language, or the one you pick in **Settings → Summary language**. Answers in Ask follow your question’s language. Settings also offers 32 app languages.

</details>

<details><summary><strong>Which call apps does Yogurt work with?</strong></summary>

<br>

> You can record calls in any app because Yogurt captures your microphone and system audio. Call detection covers Zoom, Teams and Meet. On Mac, Yogurt can also read their speaker names with Accessibility permission, when the call app shows who is speaking.

</details>

<details><summary><strong>Does Yogurt do speaker diarization and speaker recognition?</strong></summary>

<br>

> Yes, for in-person meetings. When you record a room on one microphone, Yogurt tells people apart by their voices after the meeting (speaker diarization) and labels them Speaker 1, Speaker 2 and so on. On calls, your side and the other side are already recorded separately, and names come from Zoom, Teams and Meet; when the call app doesn’t say who is talking, the line shows as Them. It all runs on your computer with a small model, about 100 MB, and voices aren’t kept after the meeting. Turn **Tell speakers apart** on or off in **Settings**.

</details>

<details><summary><strong>How does Yogurt know a call has started?</strong></summary>

<br>

> It checks which apps are using your microphone. For browser calls, it also checks the tab title or a nearby calendar event with a call link. This triggers an offer to record; recording starts only when you choose to.

</details>

<details><summary><strong>How do I connect my calendar?</strong></summary>

<br>

> On Mac, allow Calendar access in Settings. Yogurt reads the calendars already on your computer and lets you choose which ones to show. You do not sign into a calendar account in Yogurt.

</details>

## Support

- [Help](docs/README.md)
- [Discord](https://yogurt.so/discord)
- [Report a bug](https://github.com/FrigadeHQ/yogurt/issues)

## Development

- [Build and run locally](docs/building.md)
- [The `yogurt` command for a terminal](docs/cli.md)
- [Contributing](CONTRIBUTING.md)

---

Made by [Frigade](https://frigade.com?utm_source=github&utm_medium=readme&utm_campaign=yogurt), [MIT license](LICENSE). Yogurt and its logo are [trademarks](TRADEMARKS.md) of Frigade Inc.
