import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { ROOT_DIR } from '../config.js';

// Thin Node wrapper around macOS UI scripting (AppleScript and JXA via
// `osascript`, both built into macOS, so there is nothing to install).
// Needs, for the app running Node (Terminal, iTerm, ...): System Settings >
// Privacy & Security > Accessibility (to read and click controls, type) and
// Screen Recording (only for the failure screenshots).

const execFileAsync = promisify(execFile);
const AX_HELPER = path.join(ROOT_DIR, 'src', 'mac', 'ax.jxa');

async function osascript(args, timeoutMs = 60_000) {
  try {
    const { stdout } = await execFileAsync('osascript', args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 });
    return stdout.trim();
  } catch (error) {
    // osascript prints "execution error: <message> (-2700)" on stderr.
    const detail = (error.stderr || error.message || '').trim().replace(/^.*execution error: /s, '');
    throw new Error(detail || 'osascript failed');
  }
}

/** Runs the AppleScript lines; `argv` items are available as `item N of argv`. */
export function appleScript(lines, argv = []) {
  const script = ['on run argv', ...lines, 'end run'];
  return osascript([...script.flatMap((line) => ['-e', line]), ...argv]);
}

/**
 * One desktop app (ChatGPT, Gemini) seen through the accessibility API.
 * `web: true` = web-based app: labels live in the accessibility description only.
 */
export class MacApp {
  constructor({ bundleId, processName, web = false }) {
    this.bundleId = bundleId;
    this.processName = processName;
    this.web = web;
  }

  ax(command, ...args) {
    return osascript(['-l', 'JavaScript', AX_HELPER, this.processName, command, ...args, ...(this.web ? ['--web'] : [])], 90_000);
  }

  /** Labelled controls and texts of the front window: [{role, label, value?} | {role: 'AXStaticText', text}] */
  async state() {
    return JSON.parse(await this.ax('state'));
  }

  async pos(label) { return JSON.parse(await this.ax('pos', label)); }
  click(label, { right = false } = {}) { return this.ax('click', label, ...(right ? ['right'] : [])); }
  clickAt(x, y, { right = false } = {}) { return this.ax('clickat', String(Math.round(x)), String(Math.round(y)), ...(right ? ['right'] : [])); }
  press(label) { return this.ax('press', label); }
  menuItem(title) { return this.ax('menuitem', title); }

  /** Brings the app to the front and makes sure it really is in front. */
  async activate() {
    const front = await appleScript([
      `tell application id "${this.bundleId}" to activate`,
      'delay 0.4',
      `tell application "System Events" to return frontmost of (first process whose bundle identifier is "${this.bundleId}")`,
    ]);
    if (front !== 'true') throw new Error(`${this.processName} did not come to the front`);
  }

  /**
   * Presses a key in this app. The frontmost check happens in the same script,
   * right before the key, so keystrokes never go to another app (e.g. if the
   * user clicked somewhere else in the meantime).
   */
  key({ keyCode, char, command = false }) {
    const using = command ? ' using command down' : '';
    const press = keyCode !== undefined ? `key code ${keyCode}${using}` : `keystroke (item 1 of argv)${using}`;
    return appleScript([
      'tell application "System Events"',
      `  if not (frontmost of (first process whose bundle identifier is "${this.bundleId}")) then error "${this.processName} is not in front; not typing"`,
      `  ${press}`,
      'end tell',
    ], char !== undefined ? [char] : []);
  }

  paste() { return this.key({ char: 'v', command: true }); }
  selectAll() { return this.key({ char: 'a', command: true }); }
  backspace() { return this.key({ keyCode: 51 }); }
  pressReturn() { return this.key({ keyCode: 36 }); }
  pressEscape() { return this.key({ keyCode: 53 }); }

  /** Clicks a menu bar item, e.g. menu('File', 'New Chat'). */
  menu(menuName, itemName) {
    return appleScript([
      `tell application "System Events" to tell (first process whose bundle identifier is "${this.bundleId}")`,
      `  click menu item (item 2 of argv) of menu 1 of menu bar item (item 1 of argv) of menu bar 1`,
      'end tell',
    ], [menuName, itemName]);
  }

  /** Screenshot of this app's front window (for failure reports). */
  async screenshot(filePath) {
    const bounds = await appleScript([
      `tell application "System Events" to tell (first process whose bundle identifier is "${this.bundleId}")`,
      '  set {x, y} to position of front window',
      '  set {w, h} to size of front window',
      'end tell',
      'return (x as text) & "," & (y as text) & "," & (w as text) & "," & (h as text)',
    ]);
    await execFileAsync('screencapture', ['-x', `-R${bounds}`, filePath]);
  }
}

// The clipboard is shared by the whole Mac, not per app.
const clipboard = new MacApp({ bundleId: '', processName: 'System Events' });
export const setClipboardImage = (pngPath) => clipboard.ax('setclipboardimage', pngPath);
export const setClipboardText = (text) => clipboard.ax('setclipboardtext', text);
export const clearClipboard = () => clipboard.ax('clearclipboard');
/** Saves the clipboard image as PNG; returns false if the clipboard holds no image. */
export const saveClipboardImage = async (pngPath) => (await clipboard.ax('saveclipboardimage', pngPath)) === 'saved';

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
