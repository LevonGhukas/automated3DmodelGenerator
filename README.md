# Automated car render generator

Generates a clay-style car render for every car generation in the autoparts
database and uploads it to MinIO (S3-compatible storage) as a **transparent WebP**,
in the style of `assets/style-reference-v2.webp`: matte dark grey clay, front
three-quarter view facing left, closed windows, no shadow, no floor.

**No Claude / Anthropic tokens are used.** The code calls no Anthropic API (check
with `grep -ri "anthropic" src`). The images come from the ChatGPT and Gemini
desktop apps (or the Gemini website), using your own accounts.

## Two ways to generate

| Command | Uses | Runs on | Status |
|---|---|---|---|
| `npm run apps` | **ChatGPT + Gemini desktop apps**, both at the same time | macOS, Windows | **main way** |
| `npm start` | gemini.google.com in an automated Chrome (Playwright) | macOS, Linux, Windows | older, still works |

`npm run apps` is faster: ChatGPT works through the car list **from the top**,
Gemini **from the bottom**, until they meet in the middle. If one app hits its
usage limit, it pauses and the other keeps going.

## How it works

```
1. npm run export   DB (read-only, over SSH)  -> data/cars.csv          one row per car generation
2. npm run apps     ChatGPT + Gemini apps     -> images/originals/<id>.png   the untouched download
                                              -> images/<id>.webp            transparent background
                    MinIO                     -> car-renders/generations/<make>/<model>/<generation>.webp
```

For each car, the app worker:

1. opens a new chat (ChatGPT: Chat mode, outside any project),
2. pastes the reference image and the prompt from `config.json` (`[CAR NAME]` filled in),
3. checks that exactly one image and the right prompt are in the message box, then sends,
4. waits for the image and copies it out (ChatGPT: "Copy image"; Gemini: right-click > Copy Image),
5. saves the original, converts it to a transparent WebP right away, and uploads the WebP.

Everything is **resumable**: progress is saved in `data/state.json` after each car,
so you can stop (Ctrl+C) and run the same command again later. Cars already
uploaded are skipped; images generated but not uploaded yet are uploaded first.

### How the apps are driven

The desktop apps have no programming interface. The script reads and clicks their
buttons the way a screen reader does, through the system's accessibility API,
and moves images and text through the clipboard. One "desktop layer"
(`src/desktop/index.js`) gives the app workers the same commands on both systems:

| System | Helper | Uses |
|---|---|---|
| macOS | `src/mac/axhelper.swift`, compiled automatically on first use into `build/axhelper` (needs Apple's command line tools: `xcode-select --install`) | Accessibility API |
| Windows | `src/windows/uia-server.ps1`, one PowerShell process kept open | UI Automation |

Nothing is installed with npm for this. Because there is only one mouse,
keyboard and clipboard, a lock lets only one app use them at a time; the
waiting for the image (most of the time) happens in parallel.

The apps' button names ("New chat", "Copy image", ...) are built into
`src/apps/chatgpt-app.js` and `gemini-app.js` (as seen on macOS). Where an app
looks different on a system, `config.json` overrides them (see Configuration),
and `npm run inspect` shows what the script sees.

## Setup on macOS (for `npm run apps`)

Requirements: Node.js 20.12 or newer, Git, and the **ChatGPT** and **Gemini**
desktop apps, both installed, signed in and open.

```sh
git clone <repo-url> automated3DmodelGenerator
cd automated3DmodelGenerator
npm install                       # playwright, minio, sharp
cp .env.example .env              # then fill in the MINIO_* values
```

Give your terminal app (Terminal, iTerm, ...) these permissions in **System
Settings > Privacy & Security**, then quit and reopen the terminal:

- **Accessibility**: to read and click the apps' buttons and type.
- **Screen & System Audio Recording**: only for the failure screenshots in `logs/`.

Test with two cars (one per app), without uploading:

```sh
npm run apps -- --limit 2 --no-upload
```

Check `images/<id>.webp`, then start the real run:

```sh
caffeinate -di npm run apps -- --retry-failed
```

`caffeinate -di` (built into macOS) keeps the Mac and the display awake: if the
screen locks, the apps cannot be controlled.

**While it runs, do not use the Mac.** The script takes over the mouse, keyboard
and clipboard. It checks that the right app is in front before every keystroke,
so it never types into other windows, but your clicks would disturb it.
Every car leaves one chat in each app's history.

## Setup on Windows (for `npm run apps`)

Requirements: Windows 10 or 11, Node.js 20.12 or newer, Git, and the **ChatGPT**
and **Gemini** apps, both installed, signed in and open (not minimized).
PowerShell 5.1 comes with Windows. The script starts it with
`-ExecutionPolicy Bypass`, which applies to that one process only.

```powershell
git clone <repo-url> automated3DmodelGenerator
cd automated3DmodelGenerator
npm install
copy .env.example .env            # then fill in the MINIO_* values
```

Check that the script finds both apps and their buttons:

```powershell
npm run inspect                   # all open windows with their process names
npm run inspect -- chatgpt        # the buttons and texts the script sees in ChatGPT
npm run inspect -- gemini
```

If an app is not found, put its process name (from the first list) into
`apps.<app>.windows.processName` in `config.json`. If a button has another name
than on the Mac, put it into `apps.<app>.windows.labels` (the names to override
are listed at the top of `src/apps/chatgpt-app.js` and `gemini-app.js`).

Then test with two cars, and start the real run:

```powershell
npm run apps -- --limit 2 --no-upload
npm run apps -- --retry-failed
```

Keep Windows awake and unlocked while it runs (Settings > System > Power: Screen
and Sleep to *Never*): on a locked screen the apps cannot be controlled. As on
the Mac, do not use the computer meanwhile.

## Setup for `npm start` (Gemini website, any OS)

Needs Google Chrome and a desktop session (the browser window is visible).

```sh
npm run login                     # sign in to Google in the window, then close it
npm start -- --limit 3            # test: 3 cars
caffeinate -dis npm start         # the real run (macOS; see below for other systems)
```

`npm run login` opens a normal Chrome with the project's own profile
(`browser-profile/`), so Google accepts the sign-in; the automated runs reuse it.
Google may still refuse sign-in on some systems ("browser not secure").

Keep the computer awake: on Windows set Sleep to *Never* (Settings > System >
Power); on Linux disable suspend in the desktop's power settings.

## Commands

```sh
npm run apps                          # generate with both desktop apps (macOS, Windows)
npm run apps -- --only chatgpt        # only one app: chatgpt or gemini
npm start                             # generate with the Gemini website
# options for both:
  --limit 10                          # only the first 10 cars (a test)
  --make Mercedes                     # only one make
  --ids 1031,1032                     # only these generation ids
  --no-upload                         # generate only; upload later with: npm run upload
  --retry-failed                      # give cars that used up their attempts a fresh start

npm run inspect -- chatgpt            # what the script sees in an app (to fix button names)
npm run upload                        # upload everything generated but not uploaded yet
npm run status                        # progress counts
npm run status -- --show 5            # also print the next 5 prompts exactly as sent
npm run stats                         # success rates from logs/run.log
npm run export                        # refresh data/cars.csv from the database (SSH)
```

Logs are in `logs/run.log`, with `[ChatGPT]` / `[Gemini]` in front of each app's
lines. For every failed attempt there is a screenshot `logs/fail-<id>-<attempt>.png`.

## Configuration (`config.json`)

- `promptTemplate`: the prompt. Must contain `[CAR NAME]`. It asks for "no shadow
  under the car, no ground plane, no floor": the background removal only removes
  near-white, so a light grey floor or shadow drawn by the generator would stay
  in the WebP as a faint haze under the car.
- `referenceImage`: the style reference sent with every prompt
  (`assets/style-reference-v2-white.jpg`: the reference on white, because the
  generators are asked for a white background that is then removed), and the
  instruction text placed before the prompt.
- `apps`: the desktop-app workers.
  - `maxAttemptsPerCar`: attempts before a car is skipped (until `--retry-failed`).
  - `chatgpt` / `gemini`: `enabled`, `from` (`start` or `end` of the list),
    `responseTimeoutSec`, the pause between cars (`minDelaySec` / `maxDelaySec`),
    `retryDelaySec`, `limitPattern` (text that means "usage limit reached") and
    `limitWaitMinutes` (how long to pause then, if the app gives no reset time).
  - `mac.bundleId`: how the app is found on macOS. `windows.processName` (and
    optionally `windows.windowTitle`, a pattern): how it is found on Windows.
  - `mac.labels` / `windows.labels`: button and text names that differ from the
    defaults in `src/apps/*.js`. **If an app update renames a button, the failure
    screenshots in `logs/` and `npm run inspect -- <app>` show the new name.**
- `gemini`: settings of `npm start` (the website): pacing, limits and the CSS
  `selectors` of the Gemini page. `chatgpt` holds the same for chatgpt.com
  (experimental, blocked by its human check when automated).
- `output`: the WebP conversion. `size: 0` keeps the original canvas (like the
  reference); a number makes a square of that size. `whiteMinBrightness` decides
  what counts as white background; `shadowStepTolerance: 0` keeps shadow removal
  off (the renders have no shadow, and it could cut into smooth car panels).
- `minio`: `bucket` and `prefix` of the uploads. The bucket is created if missing.
- `deepseek`: optional clean car names via DeepSeek (`npm run names`). Disabled;
  names are built from the database (e.g. "Acura MDX III (YD3) (2013-2021)").

The MinIO address and keys are in `.env` (git-ignored), never in `config.json`.

## Things to know

- **Automating ChatGPT and Gemini is against their terms of use.** The accounts
  could be limited or suspended.
- Free Gemini has a daily image limit; the Gemini worker then pauses and checks
  again every 30 minutes, while ChatGPT continues.
- Images made by older versions are JPEG/PNG; they are converted to WebP when
  uploaded (into `images/webp/`).
- `browser-profile*/` folders contain logged-in sessions. They are git-ignored;
  never share them.
- The MinIO port on the server is plain HTTP, so keys and images travel unencrypted.
