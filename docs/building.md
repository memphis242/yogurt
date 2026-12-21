# Build and run Yogurt locally

## You need

- Node.js 24 and pnpm 10.7.0
- CMake
- **Mac:** Xcode Command Line Tools
- **Windows:** Rust, the Vulkan SDK, Visual Studio C++ Build Tools
- **Linux:** Rust, the Vulkan SDK, `libpulse-dev`, `pkg-config`. On Ubuntu 24.04 or newer, these packages can stand in for the Vulkan SDK:

  ```sh
  sudo apt install libpulse-dev pkg-config libvulkan-dev glslc spirv-headers
  ```

  On Fedora, Node.js 24 and those packages are:

  ```sh
  sudo dnf install nodejs24 pulseaudio-libs-devel pkgconf-pkg-config vulkan-headers vulkan-loader-devel glslc spirv-headers-devel cmake gcc-c++
  # make `node` and `npm` Node 24 (Fedora keeps node-22 alongside)
  sudo dnf install --allowerasing nodejs24-bin nodejs24-npm-bin
  ```

On Linux, clone into a folder whose path has no spaces: Electron's sandbox can't start from one.

## Run it

```sh
git clone https://github.com/FrigadeHQ/yogurt.git
cd yogurt
pnpm install --frozen-lockfile
pnpm -C app native   # builds the audio, system and transcription helpers (first time, and after they change)
pnpm dev             # opens Yogurt from source (stops with the fix if the helpers aren't built)
```

The first run downloads the AI models, like the installed app.

- **Separate profile:** `YOGURT_USER_DATA=/tmp/yogurt-dev pnpm dev` keeps your real meetings out of it.
- **Without models:** `YOGURT_FAKE=1 pnpm dev` swaps in a fake transcriber, notes model and call audio, so the whole app runs in seconds.
- **To look at a change:** `pnpm preview` is both of those with made-up meetings to look at. It runs beside the Yogurt you use and leaves it alone: a new profile each time, removed when you quit, with no shortcut taken, no link opened and nothing uploaded. Page changes show as you save them. `pnpm dev --first-run-preview` shows the first run the same way, on an empty library.
- **With the real microphone (Mac):** `pnpm dev:real` records and transcribes for real in a profile of its own, `~/Library/Application Support/Yogurt Dev`, so your real meetings stay out of it. It builds the helpers when they are missing, and its first run downloads the models again, into that profile (`YOGURT_MODELS_DIR=<a folder>` puts them elsewhere). It opens Electron the way Finder does, so macOS asks for the microphone and the computer's sound in Electron's name and not your terminal's: allow them once, and once more after an Electron upgrade. What Electron prints goes to `logs/main.log` in the profile. It answers the same shortcuts as an installed Yogurt, so quit that one while you use it.
- **Linux sandbox:** on Ubuntu 24.04 and other systems that turn off unprivileged user namespaces, Electron's sandbox helper must be owned by root. `pnpm dev` prints the two `sudo` commands when it isn't, and they're needed again after `node_modules` is reinstalled.

## Test

```sh
pnpm -C app typecheck
pnpm -C app test   # unit tests
pnpm -C app e2e    # builds, then drives the app with Playwright in fake mode
```

## Build an installer

```sh
pnpm -C app build
pnpm -C app exec electron-builder --mac   # or --win, --linux, on that platform
```

Installers land in `app/dist/`. They're unsigned unless signing is set up; see `app/scripts/release-mac.sh` for the Mac.

## Release

`sh app/scripts/release.sh X.Y.Z` sets the version, tags it and pushes. GitHub Actions builds Mac (signed and notarized), Windows and Linux, and publishes one release once all three pass. Installed copies update from it.

### Microsoft Store

After a release is published, the `store` job in `.github/workflows/release.yml` runs `app/scripts/store-update.sh`:

- copies `Yogurt-windows-x64-setup.exe` from the release to `https://yogurtdownloads.blob.core.windows.net/releases/v<version>/Yogurt-windows-x64-setup.exe` (the Store needs a versioned link that doesn't redirect). It never overwrites a version that's there, and checks the link answers 200 without a redirect and has the release's sha256;
- changes the Store package's link to it (architecture, languages, `/S` and return codes stay as they are), commits it, waits for the draft to be ready and submits it with the [Microsoft Store submission API](https://learn.microsoft.com/en-us/windows/apps/publish/store-submission-api). Certification then shows in Partner Center.

A Store failure fails only that job; the GitHub release stays. To retry, re-run the failed job.

It needs four repository secrets, and skips ("Microsoft Store update skipped: secrets not set") until all are set:

| Secret | What |
|---|---|
| `MS_STORE_TENANT_ID` | Directory (tenant) ID of the Entra app |
| `MS_STORE_CLIENT_ID` | Application (client) ID of the Entra app |
| `MS_STORE_CLIENT_SECRET` | A client secret of the Entra app (expires within 24 months: renew it) |
| `MS_STORE_SELLER_ID` | Seller ID of the Partner Center account (Account settings → Legal info) |

One-time setup:

1. Make sure the Partner Center account is associated with the company's Microsoft Entra ID directory (Account settings → Tenants).
2. In Partner Center → Account settings → User management → Microsoft Entra applications, add an Entra app with the **Manager** role (create one there if needed). Its settings show the tenant ID and client ID.
3. In the Azure portal → Microsoft Entra ID → App registrations → that app → Certificates & secrets, create a client secret (Microsoft suggests under 12 months).
4. In the Azure portal, give the same app **Storage Blob Data Contributor** on the `yogurtdownloads` storage account (resource group `yogurt-downloads`).
5. Add the four secrets to the repository (Settings → Secrets and variables → Actions).

## Newer notes models on Linux: building the engine from source

Settings → Models offers Muse Glimmer 1.5 and Qwen4 for choosing by hand. Both were released after the llama.cpp that
`node-llama-cpp` 3.22 ships (v0.5.0, and v1.0.0 in 3.22.4), which stops at their tokenizers
(`unknown pre-tokenizer type: 'inkling2'`). They load with llama.cpp v1.1.1 or later, so until `node-llama-cpp`
ships one, the engine is built from source on the computer that runs them. A model chosen in Settings that the
engine can't load fails when its first summary is written; the log (`NOTES`) says why.

The steps, from the repository root, with `git`, `cmake` and `gcc-c++` installed:

```sh
L=node_modules/node-llama-cpp/llama
git clone --depth 1 --branch v1.1.1 https://github.com/ggml-org/llama.cpp $L/llama.cpp
printf '{\n    "tag": "v1.1.1",\n    "llamaCppGithubRepo": "ggml-org/llama.cpp"\n}\n' > $L/llama.cpp.info.json
# node-llama-cpp's binding reads two fields of llama.cpp's template values that v1.1 renamed
sed -i 's/converted->unordered.reserve(length);/converted->key_index.reserve(length);/; s/value->val_str.parts) {/value->as_string().parts) {/' $L/addon/AddonJinjaRenderer.cpp
npx --no node-llama-cpp source build --gpu false      # the processor
npx --no node-llama-cpp source build --gpu vulkan     # optional: needs vulkan-headers, vulkan-loader-devel and glslc
```

`node-llama-cpp` then uses the build in `$L/localBuilds` in place of its own. `pnpm install` puts the shipped engine
back. Checked with `node-llama-cpp` 3.22.4 and the processor build: Muse Glimmer 1.5's vocabulary and chat template
load. Not checked: 3.22.1 (the version this repository pins), the Vulkan build, and a full run of either model.
