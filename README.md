# Automated car render generator

Generates a clay-style render (see `assets/style-reference.jpg`) for every car
generation in the autoparts database, using the **Gemini web app on a free Google
account**, and uploads the images to MinIO.

**No Claude / Anthropic tokens are used.** The code calls no Anthropic API (you can
check with `grep -ri "anthropic\|claude" src`). It only talks to:

| Step | Service | Account |
|---|---|---|
| `export` | Postgres in `autoparts-services-db-1`, over SSH | your SSH key |
| `names` | DeepSeek, via the DeepSeek Harness CLI (`dsh`) | your DeepSeek account |
| `start` | gemini.google.com in a real Chrome window | your Google account |
| `start` / `upload` | MinIO `autoparts-services-minio-1` | keys in `.env` |

## How it works

```
1. npm run export   DB (read-only)        -> data/cars.csv     one row per generation
2. npm run names    DeepSeek              -> data/names.json   clean names, e.g. "Mercedes-Benz C-Class W205 (2014-2021)"
3. npm start        Gemini web + MinIO    -> images/<id>.png   then car-renders/generations/<make>/<model>/<generation>.png
```

Every step is **resumable**. Progress is saved in `data/state.json` after each car,
so you can stop (Ctrl+C) or restart the computer and run the same command again.

For each car, `npm start` opens a new Gemini chat, attaches the style reference
image, pastes the prompt from `config.json` (with `[CAR NAME]` filled in), waits for
the image, downloads it in full size and uploads it. When Gemini reports the
free-plan limit, the script **waits** (`dailyLimitWaitHours`) and continues, so it
can be left running for days.

## Recommended split between computers

- **This Mac** (it has SSH access and DeepSeek Harness): run `npm run export` and
  `npm run names`, check `data/names.json`, and commit `data/cars.csv` +
  `data/names.json`. These two steps need no `npm install`.
- **The long-running computer**: clone the repo and run only `npm start`. It then
  needs neither SSH nor DeepSeek, only Chrome, a Google login and the MinIO keys.

## Setup on the long-running computer

Requirements: Node.js 20.12 or newer, Git, Google Chrome. It works on macOS,
Windows and Linux, but it needs a desktop session (the browser window is visible).

```sh
git clone <repo-url> automated3DmodelGenerator
cd automated3DmodelGenerator
npm install                       # installs playwright + minio
cp .env.example .env              # then fill in MINIO_ACCESS_KEY / MINIO_SECRET_KEY
npm run login                     # sign in to Google in the window, then close it
npm start -- --limit 3            # test: 3 cars, check images/ and MinIO
npm start                         # the real run
```

If Chrome is not installed, set `"browserChannel": ""` in `config.json` and run
`npx playwright install chromium` to use Playwright's own Chromium.

### Keep the computer awake

- **macOS:** `caffeinate -dis npm start`
- **Windows:** Settings → System → Power → set "Sleep" to *Never* (while plugged in).
- **Linux:** disable suspend in your desktop's power settings.

## Commands

```sh
npm run status                    # progress counts
npm run status -- --show 5        # also print the next 5 prompts exactly as sent
npm start -- --make Mercedes      # only one make
npm start -- --ids 1031,1032      # only these generation ids
npm start -- --no-upload          # generate only, upload later with: npm run upload
npm start -- --retry-failed       # after the big run: retry cars that used up their attempts
npm run names -- --redo           # regenerate all names
```

Logs are in `logs/run.log`. For each failed car there is a screenshot in `logs/`.

## Configuration (`config.json`)

- `promptTemplate`: your prompt. Must contain `[CAR NAME]`.
- `referenceImage`: attaches `assets/style-reference.jpg` to every chat so all
  images match one style. Set `enabled: false` to send the text prompt only.
- `gemini.minDelaySec` / `maxDelaySec`: random pause between cars (be gentle).
- `gemini.maxImagesPerDay`: your own daily cap (`0` = no cap, rely on Gemini's).
- `gemini.dailyLimitWaitHours`: how long to wait after Gemini's limit message.
- `gemini.maxAttemptsPerCar`, `maxConsecutiveFailures`: when to give up on a car,
  and when to stop the run entirely (usually means Gemini changed its page).
- `gemini.selectors`: CSS selectors for the Gemini page. **If Gemini changes its
  layout, this is the place to fix it.** The failure screenshots in `logs/` help.
- `minio.bucket` / `prefix`: where images go. The bucket is created if missing.

## Things to know

- **Google's terms do not allow automated use of Gemini.** The account could be
  limited or suspended. Use a separate Google account for this, not your main one.
- The free plan has a daily image limit, so ~2,500 images will take days.
- Free-plan Gemini images may carry a visible Gemini watermark; check the first test images.
- `browser-profile/` contains the logged-in Google session. It is git-ignored; never share it.
- The MinIO port (19000) on the server is plain HTTP, so keys and images travel unencrypted.
