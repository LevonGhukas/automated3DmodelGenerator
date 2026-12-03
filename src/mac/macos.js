import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../config.js';
import { log } from '../log.js';

// macOS backend of the desktop layer (src/desktop/index.js): a wrapper around
// src/mac/axhelper.swift, a small Swift program that reads
// and drives desktop apps through the macOS Accessibility API (plus keyboard,
// mouse and clipboard). Nothing to install: `swiftc` comes with Apple's command
// line tools. Needs, for the app running Node (Terminal, iTerm, ...): System
// Settings > Privacy & Security > Accessibility, and Screen Recording (only for
// the failure screenshots).

const execFileAsync = promisify(execFile);
const HELPER_SOURCE = path.join(ROOT_DIR, 'src', 'mac', 'axhelper.swift');
const HELPER_BINARY = path.join(ROOT_DIR, 'build', 'axhelper');

/**
 * Compiles the helper if it is missing or older than its source (e.g. after a
 * `git pull`). Takes a few seconds, once.
 */
function ensureHelper() {
  const needsBuild = !fs.existsSync(HELPER_BINARY)
    || fs.statSync(HELPER_BINARY).mtimeMs < fs.statSync(HELPER_SOURCE).mtimeMs;
  if (!needsBuild) return;
  log.info('Compiling the macOS helper (build/axhelper), once ...');
  fs.mkdirSync(path.dirname(HELPER_BINARY), { recursive: true });
  try {
    execFileSync('swiftc', ['-O', HELPER_SOURCE, '-o', HELPER_BINARY], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    throw new Error(`Cannot compile src/mac/axhelper.swift (needs Apple's command line tools: xcode-select --install): ${error.stderr?.toString().trim() || error.message}`);
  }
}

async function helper(args, timeoutMs = 30_000) {
  ensureHelper();
  try {
    const { stdout } = await execFileAsync(HELPER_BINARY, args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024 });
    return stdout.trim();
  } catch (error) {
    throw new Error((error.stderr || error.message || 'axhelper failed').trim());
  }
}

// Virtual key codes of a US/ANSI keyboard layout (position-based, so they work
// with any layout for these keys).
const KEY = { a: 0, v: 9, return: 36, backspace: 51, escape: 53 };

/** One desktop app (ChatGPT, Gemini), identified by its bundle id. */
export class MacApp {
  constructor({ bundleId }) {
    this.bundleId = bundleId;
  }

  run(...args) { return helper([this.bundleId, ...args]); }

  /** Labelled controls and texts of the front window: [{role, label, value?} | {role: 'AXStaticText', text}] */
  async state() { return JSON.parse(await this.run('state')); }

  async pos(label) { return JSON.parse(await this.run('pos', label)); }
  click(label, { right = false } = {}) { return this.run('click', label, ...(right ? ['right'] : [])); }
  clickAt(x, y, { right = false } = {}) { return this.run('clickat', String(Math.round(x)), String(Math.round(y)), ...(right ? ['right'] : [])); }
  hover(x, y) { return this.run('hover', String(Math.round(x)), String(Math.round(y))); }
  press(label) { return this.run('press', label); }
  menuItem(title) { return this.run('menuitem', title); }
  /** Clicks a menu bar item, e.g. menu('File', 'New Chat'). */
  menu(menuName, itemName) { return this.run('menu', menuName, itemName); }

  /** Brings the app to the front and checks that it really is in front. */
  activate() { return this.run('activate'); }

  /**
   * Presses a key. The helper checks right before the key that this app is in
   * front, so keystrokes never go to another app.
   */
  key(code, { command = false } = {}) { return this.run('key', String(code), ...(command ? ['cmd'] : [])); }

  paste() { return this.key(KEY.v, { command: true }); }
  selectAll() { return this.key(KEY.a, { command: true }); }
  backspace() { return this.key(KEY.backspace); }
  pressReturn() { return this.key(KEY.return); }
  pressEscape() { return this.key(KEY.escape); }

  /** Screenshot of this app's front window (for failure reports). */
  async screenshot(filePath) {
    const bounds = await this.run('bounds');
    await execFileAsync('screencapture', ['-x', `-R${bounds}`, filePath]);
  }
}

// The clipboard is shared by the whole Mac, not per app.
const clipboard = (...args) => helper(['-', ...args]);
export const setClipboardImage = (pngPath) => clipboard('setclipboardimage', pngPath);
export const setClipboardText = (text) => clipboard('setclipboardtext', text);
export const clearClipboard = () => clipboard('clearclipboard');
/** Saves the clipboard image as PNG; returns false if the clipboard holds no image. */
export const saveClipboardImage = async (pngPath) => (await clipboard('saveclipboardimage', pngPath)) === 'saved';

export const createApp = (settings) => {
  if (!settings.bundleId) throw new Error('Set "bundleId" in the app\'s "mac" settings in config.json.');
  return new MacApp({ bundleId: settings.bundleId });
};
