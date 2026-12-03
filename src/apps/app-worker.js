import { createDesktopApp, uiLock } from '../desktop/index.js';
import { DailyLimitError, parseResetTime } from '../chat-session.js';

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export const hasLabel = (state, label) => state.some((item) => item.label === label);
export const labelStartsWith = (state, prefix) => state.filter((item) => item.label?.startsWith(prefix));

/**
 * Base class of a desktop-app worker. One image = three phases:
 *   1. prepare and send (uses the screen, keyboard and clipboard → under uiLock)
 *   2. wait for the answer (only READS the app's window → no lock, so the
 *      other app can be driven meanwhile)
 *   3. copy the image out (screen + clipboard → under uiLock)
 * Subclasses implement send(), waitForAnswer() and copyImage(), and define
 * DEFAULT_LABELS: the names of the buttons and texts they look for. Those are
 * the macOS names; config.json can override any of them per system
 * ("labels" inside "mac" / "windows"), because the apps differ between systems.
 */
export class AppWorker {
  static DEFAULT_LABELS = {};

  constructor(settings) {
    this.settings = settings;
    this.name = settings.name;
    this.labels = { ...this.constructor.DEFAULT_LABELS, ...settings.labels };
    this.app = createDesktopApp(settings);
  }

  /** Generates one image; returns the path of the saved PNG. */
  async generate(prompt, carName, outBase, referencePng) {
    await uiLock.run(() => this.send(prompt, carName, referencePng));
    await this.waitForAnswer(prompt);
    return uiLock.run(() => this.copyImage(`${outBase}.png`, prompt));
  }

  /** Polls `check` until it returns a truthy value; throws after `timeoutMs`. */
  async waitUntil(what, timeoutMs, check, intervalMs = 250) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const result = await check();
      if (result) return result;
      if (Date.now() > end) throw new Error(`${this.name}: timed out waiting for ${what}`);
      await pause(intervalMs);
    }
  }

  /** The message box (role AXTextArea with the composer label), if on screen. */
  composer(state) {
    return state.find((item) => item.role === 'AXTextArea' && item.label === this.labels.composer);
  }

  /** The answer's own text: all visible texts that are not part of our prompt. */
  answerText(state, prompt) {
    return state
      .filter((item) => item.role === 'AXStaticText' && !prompt.includes(item.text.trim()))
      .map((item) => item.text.trim())
      .join(' ')
      .replace(/\s+/g, ' ');
  }

  /**
   * Called when the app answered with text instead of an image: a usage limit
   * becomes DailyLimitError (the runner waits and retries later), anything else
   * a normal failure (the runner retries soon).
   */
  failWithText(text) {
    const { limitPattern, outOfImagesPattern } = this.settings;
    const limitRegex = new RegExp([limitPattern, outOfImagesPattern].filter(Boolean).join('|'), 'i');
    if (limitRegex.test(text)) throw new DailyLimitError(text.slice(0, 300), parseResetTime(text));
    throw new Error(`${this.name} answered without an image: "${text.slice(0, 200) || '(no text)'}"`);
  }

  screenshot(filePath) {
    return this.app.screenshot(filePath);
  }
}
