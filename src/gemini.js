import fs from 'node:fs';
import { chromium } from 'playwright';
import { resolveFromRoot } from './config.js';
import { log } from './log.js';

/** Gemini said the free-plan image limit is used up. Not counted as a car failure. */
export class DailyLimitError extends Error {}
/** The browser profile is not signed in to Google. */
export class NotLoggedInError extends Error {}

// Phrases Gemini uses when you hit a usage limit. Checked case-insensitively
// against the latest answer.
const LIMIT_PATTERN = /(reached|hit|used up) (your|the) .{0,30}limit|limit (resets|will reset)|try again (later|tomorrow)|can't (create|generate) (more|any more) images/i;

/**
 * Opens a real Chrome window with a persistent profile (browser-profile/).
 * You sign in once with `npm run login`; the session is reused afterwards.
 */
export async function openBrowser(gemini) {
  // chromiumSandbox: Playwright turns Chrome's security sandbox off by default
  // (--no-sandbox), which makes Chrome show a warning. Keep it on.
  const options = { headless: false, chromiumSandbox: gemini.chromiumSandbox ?? true, acceptDownloads: true, viewport: { width: 1400, height: 1000 } };
  if (gemini.browserChannel) options.channel = gemini.browserChannel;
  try {
    return await chromium.launchPersistentContext(resolveFromRoot(gemini.profileDir), options);
  } catch (error) {
    throw new Error(
      `Cannot start the browser (${gemini.browserChannel || 'bundled Chromium'}): ${error.message}\n` +
      'If Google Chrome is not installed, either install it or set "browserChannel": "" in config.json ' +
      'and run `npx playwright install chromium`.',
    );
  }
}

export class GeminiSession {
  constructor(context, gemini) {
    this.context = context;
    this.gemini = gemini;
    this.sel = gemini.selectors;
    this.page = null;
    // Becomes true if Chrome closes or crashes, so the run loop can open a new one.
    this.closed = false;
    context.on('close', () => { this.closed = true; });
  }

  static async open(gemini) {
    const context = await openBrowser(gemini);
    const session = new GeminiSession(context, gemini);
    session.page = context.pages()[0] ?? await context.newPage();
    session.page.on('close', () => { session.closed = true; });
    return session;
  }

  async close() {
    await this.context.close().catch(() => {});
  }

  /** Every car gets a fresh chat, so earlier images do not influence the next one. */
  async newChat() {
    await this.page.goto(this.gemini.url, { waitUntil: 'domcontentloaded' });
    if (this.page.url().includes('accounts.google.com')) {
      throw new NotLoggedInError('Not signed in to Google. Run `npm run login` first.');
    }
    try {
      await this.page.locator(this.sel.input).first().waitFor({ state: 'visible', timeout: 45_000 });
    } catch {
      throw new NotLoggedInError('Gemini chat input not found. Either you are not signed in (run `npm run login`) or the Gemini page changed (update "selectors" in config.json).');
    }
  }

  async attachImage(filePath) {
    // Opening the "Upload & tools" menu makes Gemini add hidden <input type=file>
    // elements to the page. We put the file straight into the image input instead
    // of clicking through the OS file dialog, which automation cannot control well.
    await this.page.locator(this.sel.toolsMenuButton).first().click();
    const input = this.page.locator(this.sel.imageFileInput).first();
    await input.waitFor({ state: 'attached', timeout: 10_000 });
    await input.setInputFiles(filePath);
    await this.page.keyboard.press('Escape'); // close the menu
    await this.page.locator(this.sel.attachmentPreview).first().waitFor({ state: 'visible', timeout: 30_000 });
  }

  /** Switches the chat to "Create image" mode, so Gemini always answers with an image. */
  async selectImageTool() {
    const menuItems = this.page.locator(this.sel.toolsMenuItem);
    const imageItem = menuItems.filter({ hasText: this.gemini.imageToolName }).first();

    // The menu has a closing animation. Clicking the button while the previous menu
    // is still closing does nothing, so wait until it is gone, then retry the click
    // until the menu really opens.
    await menuItems.first().waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {});
    for (let attempt = 1; attempt <= 3; attempt++) {
      await this.page.locator(this.sel.toolsMenuButton).first().click();
      const opened = await imageItem.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true, () => false);
      if (opened) break;
      if (attempt === 3) throw new Error(`"${this.gemini.imageToolName}" menu item did not appear`);
      await this.page.keyboard.press('Escape');
      await this.page.waitForTimeout(1_000);
    }
    await imageItem.click();
    await this.page.locator(this.sel.imageToolActive).first().waitFor({ state: 'visible', timeout: 10_000 });
  }

  /**
   * Generates one image and saves it as `<outBase>.<ext>`. Returns the file path.
   * Throws DailyLimitError, NotLoggedInError or a plain Error.
   */
  async generate(prompt, outBase, referenceImagePath) {
    await this.newChat();
    if (referenceImagePath) await this.step('attach reference image', () => this.attachImage(referenceImagePath));
    if (this.gemini.useImageTool) await this.step('select "Create image"', () => this.selectImageTool());

    const input = this.page.locator(this.sel.input).first();
    await this.step('type prompt', async () => {
      await input.click({ timeout: 15_000 });
      await input.fill(prompt);
    });

    // The send button stays disabled while the reference image is still uploading.
    const send = this.page.locator(this.sel.sendButton).first();
    await this.step('send', async () => {
      await waitUntil(() => send.isEnabled(), 60_000, 'Send button never became enabled');
      await send.click({ timeout: 15_000 });
    });

    const deadline = Date.now() + this.gemini.responseTimeoutSec * 1000;
    let idleSince = null;
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(2_000);

      const image = this.page.locator(this.sel.generatedImage).last();
      if (await image.count() > 0 && await isLoaded(image)) return this.saveImage(image, outBase);

      // innerText starts with a hidden screen-reader label ("Gemini said"); drop it.
      const answer = (await this.page.locator(this.sel.modelResponse).last().innerText({ timeout: 1_000 }).catch(() => ''))
        .replace(/^\s*Gemini said\s*/i, '');
      if (LIMIT_PATTERN.test(answer)) throw new DailyLimitError(answer.trim().slice(0, 300));

      // Gemini finished answering, but with text only (refusal, question, ...).
      const busy = await this.page.locator(this.sel.stopButton).first().isVisible().catch(() => false);
      if (!busy && answer.trim()) {
        idleSince ??= Date.now();
        if (Date.now() - idleSince > 20_000) throw new Error(`Gemini answered without an image: ${answer.trim().slice(0, 200)}`);
      } else {
        idleSince = null;
      }
    }
    throw new Error(`No image after ${this.gemini.responseTimeoutSec}s`);
  }

  /**
   * Runs one step of the flow. If it fails, the error says WHICH step failed and
   * what dialog/popup (if any) was covering the page, instead of a bare
   * "locator.click: Timeout" that could come from anywhere.
   */
  async step(name, action) {
    try {
      return await action();
    } catch (error) {
      if (error instanceof DailyLimitError || error instanceof NotLoggedInError) throw error;
      const popup = await this.visiblePopupText();
      throw new Error(`step "${name}" failed: ${error.message.split('\n')[0]}${popup ? ` | popup on page: "${popup}"` : ''}`);
    }
  }

  /** Text of a visible dialog / overlay, if any (often the reason a click fails). */
  async visiblePopupText() {
    const dialogs = this.page.locator('[role="dialog"], [role="alertdialog"], mat-dialog-container, .cdk-overlay-pane');
    const count = await dialogs.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const dialog = dialogs.nth(i);
      if (!(await dialog.isVisible().catch(() => false))) continue;
      const text = (await dialog.innerText({ timeout: 1_000 }).catch(() => '')).replace(/\s+/g, ' ').trim();
      if (text) return text.slice(0, 200);
    }
    return '';
  }

  async saveImage(image, outBase) {
    // Preferred: Gemini's own "Download full size image" button (best resolution).
    try {
      await image.hover();
      const downloadPromise = this.page.waitForEvent('download', { timeout: 60_000 });
      await this.page.locator(this.sel.downloadButton).last().click({ timeout: 10_000 });
      const download = await downloadPromise;
      const ext = (download.suggestedFilename().match(/\.(png|jpe?g|webp)$/i)?.[0] ?? '.png').toLowerCase();
      const filePath = outBase + ext;
      await download.saveAs(filePath);
      return filePath;
    } catch (error) {
      log.warn(`Full-size download failed (${error.message.split('\n')[0]}); saving the displayed image instead.`);
    }

    // Fallback: fetch the <img> source directly (may be a lower resolution).
    const src = await image.getAttribute('src');
    let buffer;
    if (src.startsWith('blob:') || src.startsWith('data:')) {
      const base64 = await image.evaluate(async (el) => {
        const bytes = new Uint8Array(await (await fetch(el.src)).arrayBuffer());
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
      });
      buffer = Buffer.from(base64, 'base64');
    } else {
      const response = await this.context.request.get(src);
      if (!response.ok()) throw new Error(`Image fetch failed with HTTP ${response.status()}`);
      buffer = await response.body();
    }
    const filePath = outBase + extensionFromBytes(buffer);
    fs.writeFileSync(filePath, buffer);
    return filePath;
  }

  async screenshot(filePath) {
    await this.page.screenshot({ path: filePath, fullPage: false }).catch(() => {});
  }
}

async function isLoaded(locator) {
  return locator.evaluate((el) => el.complete && el.naturalWidth > 0).catch(() => false);
}

async function waitUntil(check, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(message);
}

function extensionFromBytes(buffer) {
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return '.png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return '.jpg';
  if (buffer.subarray(0, 4).toString() === 'RIFF') return '.webp';
  return '.png';
}
