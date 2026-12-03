// The desktop layer: one interface to drive desktop apps (read the window, click,
// type, clipboard), with one backend per operating system:
//   macOS   -> src/mac/macos.js      (Swift helper, Accessibility API)
//   Windows -> src/windows/windows.js (PowerShell, UI Automation)
// The app workers (src/apps/) only use what is exported here.

const backends = {
  darwin: () => import('../mac/macos.js'),
  win32: () => import('../windows/windows.js'),
};

export const desktopSupported = Boolean(backends[process.platform]);

/** The key of the per-system settings in config.json ("mac" or "windows"). */
export const platformKey = { darwin: 'mac', win32: 'windows' }[process.platform];

const backend = desktopSupported ? await backends[process.platform]() : null;

function requireBackend() {
  if (!backend) throw new Error(`Desktop apps can only be driven on macOS and Windows, not on ${process.platform}.`);
  return backend;
}

/** An app handle with: state, pos, click, clickAt, press, menuItem, menu, activate, paste, selectAll, ... */
export const createDesktopApp = (settings) => requireBackend().createApp(settings);

// The clipboard is shared by the whole computer, not per app.
export const setClipboardImage = (pngPath) => requireBackend().setClipboardImage(pngPath);
export const setClipboardText = (text) => requireBackend().setClipboardText(text);
export const clearClipboard = () => requireBackend().clearClipboard();
/** Saves the clipboard image as PNG; resolves false if the clipboard holds no image. */
export const saveClipboardImage = (pngPath) => requireBackend().saveClipboardImage(pngPath);

/** Top-level windows with their process names (Windows only; helps fill in config.json). */
export const listWindows = () => requireBackend().listWindows?.() ?? Promise.resolve('');

/** Stops helper processes so Node can exit. */
export const shutdownDesktop = () => backend?.shutdown?.();

/**
 * Only one worker may use the screen, keyboard and clipboard at a time (there is
 * only one of each), but both can WAIT for their image at the same time.
 * `uiLock.run(fn)` runs fn once every earlier fn has finished.
 */
class Lock {
  #tail = Promise.resolve();
  run(fn) {
    const result = this.#tail.then(fn);
    this.#tail = result.catch(() => {}); // a failure must not block the next user
    return result;
  }
}
export const uiLock = new Lock();
