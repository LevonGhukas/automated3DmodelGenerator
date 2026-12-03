import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { ROOT_DIR } from '../config.js';
import { log } from '../log.js';

// Windows backend of the desktop layer: talks to src/windows/uia-server.ps1, a
// PowerShell script that uses Windows' built-in UI Automation. Nothing to
// install (PowerShell 5.1 comes with Windows 10/11). The PowerShell process is
// started once and kept open, because starting PowerShell takes ~1 s.

const SERVER_SCRIPT = path.join(ROOT_DIR, 'src', 'windows', 'uia-server.ps1');

class UiaServer {
  #child = null;
  #pending = new Map();
  #nextId = 1;

  #start() {
    // -ExecutionPolicy Bypass applies to this one process only (it does not
    // change the computer's policy); -Sta is required for the clipboard.
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Sta', '-File', SERVER_SCRIPT],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.#onAnswer(line));
    let errors = '';
    child.stderr.on('data', (chunk) => { errors += chunk; });
    child.on('exit', (code) => {
      if (this.#child === child) this.#child = null;
      const message = `the PowerShell UI Automation helper stopped (exit code ${code})${errors.trim() ? `: ${errors.trim()}` : ''}`;
      for (const { reject, timer } of this.#pending.values()) { clearTimeout(timer); reject(new Error(message)); }
      this.#pending.clear();
      if (code) log.error(message);
    });
    this.#child = child;
  }

  #onAnswer(line) {
    let answer;
    try { answer = JSON.parse(line); } catch { return; } // not ours (e.g. a PowerShell warning)
    const request = this.#pending.get(answer.id);
    if (!request) return;
    this.#pending.delete(answer.id);
    clearTimeout(request.timer);
    if (answer.ok) request.resolve(answer.result);
    else request.reject(new Error(answer.error));
  }

  request(cmd, app, args, timeoutMs = 30_000) {
    if (!this.#child) this.#start();
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`UI Automation helper: "${cmd}" took longer than ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#child.stdin.write(`${JSON.stringify({ id, cmd, app, args })}\n`);
    });
  }

  stop() {
    this.#child?.stdin.end(); // the script exits when its input closes
    this.#child = null;
  }
}

const server = new UiaServer();

/** One desktop app (ChatGPT, Gemini), found by process name and/or window title. */
export class WindowsApp {
  constructor({ processName, windowTitle = '' }) {
    if (!processName && !windowTitle) throw new Error('Set "processName" (or "windowTitle") in the app\'s "windows" settings in config.json.');
    this.target = { processName, windowTitle };
  }

  run(cmd, ...args) { return server.request(cmd, this.target, args); }

  async state() { return JSON.parse(await this.run('state')); }
  async pos(label) { return JSON.parse(await this.run('pos', label)); }
  click(label, { right = false } = {}) { return this.run('click', label, ...(right ? ['right'] : [])); }
  clickAt(x, y, { right = false } = {}) { return this.run('clickat', String(Math.round(x)), String(Math.round(y)), ...(right ? ['right'] : [])); }
  hover(x, y) { return this.run('hover', String(Math.round(x)), String(Math.round(y))); }
  press(label) { return this.run('press', label); }
  menuItem(title) { return this.run('menuitem', title); }
  menu(menuName, itemName) { return this.run('menu', menuName, itemName); }
  activate() { return this.run('activate'); }

  // Ctrl on Windows where the Mac uses Cmd.
  paste() { return this.run('key', 'v', 'ctrl'); }
  selectAll() { return this.run('key', 'a', 'ctrl'); }
  backspace() { return this.run('key', 'backspace'); }
  pressReturn() { return this.run('key', 'return'); }
  pressEscape() { return this.run('key', 'escape'); }

  screenshot(filePath) { return this.run('screenshot', filePath); }
}

export const createApp = (settings) => new WindowsApp(settings);
export const listWindows = () => server.request('windows', {}, []);

const clipboard = (cmd, ...args) => server.request(cmd, {}, args);
export const setClipboardImage = (pngPath) => clipboard('setclipboardimage', pngPath);
export const setClipboardText = (text) => clipboard('setclipboardtext', text);
export const clearClipboard = () => clipboard('clearclipboard');
export const saveClipboardImage = async (pngPath) => (await clipboard('saveclipboardimage', pngPath)) === 'saved';

export const shutdown = () => server.stop();
