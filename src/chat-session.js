import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { resolveFromRoot } from './config.js';
import { log } from './log.js';

/** The provider said its image limit is used up. Not counted as a car failure. */
export class DailyLimitError extends Error {
  constructor(message, resetAt = null) {
    super(message);
    this.resetAt = resetAt; // Date when images are available again, if the site said so
  }
}
/** The browser profile is not signed in. */
export class NotLoggedInError extends Error {}

/**
 * Opens a real Chrome window with a persistent profile (one folder per provider).
 * You sign in once with `npm run login`; the session is reused afterwards.
 */
export async function openBrowser(chat) {
  // chromiumSandbox: Playwright turns Chrome's security sandbox off by default
  // (--no-sandbox), which makes Chrome show a warning. Keep it on.
  const options = { headless: false, chromiumSandbox: chat.chromiumSandbox ?? true, acceptDownloads: true, viewport: { width: 1400, height: 1000 } };
  if (chat.browserChannel) options.channel = chat.browserChannel;
  try {
    return await chromium.launchPersistentContext(resolveFromRoot(chat.profileDir), options);
  } catch (error) {
    throw new Error(
      `Cannot start the browser (${chat.browserChannel || 'bundled Chromium'}): ${error.message}\n` +
      'If Google Chrome is not installed, either install it or set "browserChannel": "" in config.json ' +
      'and run `npx playwright install chromium`.',
    );
  }
}

/**
 * Drives a chat website (Gemini or ChatGPT) to generate one image per car.
 * Everything that differs between the two sites (URL, selectors, whether the
 * upload input is behind a menu, limit messages, ...) comes from its section in
 * config.json, so the flow below is shared.
 */
export class ChatSession {
  constructor(context, chat) {
    this.context = context;
    this.chat = chat;
    this.sel = chat.selectors;
    this.limitPattern = new RegExp(chat.limitPattern, 'i');
    this.page = null;
    // Becomes true if Chrome closes or crashes, so the run loop can open a new one.
    this.closed = false;
    context.on('close', () => { this.closed = true; });
  }

  static async open(chat) {
    const context = await openBrowser(chat);
    const session = new ChatSession(context, chat);
    session.page = context.pages()[0] ?? await context.newPage();
    session.page.on('close', () => { session.closed = true; });
    return session;
  }

  async close() {
    await this.context.close().catch(() => {});
  }

  /** Every car gets a fresh chat, so earlier images do not influence the next one. */
  async newChat() {
    await this.page.goto(this.chat.url, { waitUntil: 'domcontentloaded' });
    if (this.chat.loginUrlHints.some((hint) => this.page.url().includes(hint))) {
      throw new NotLoggedInError(`Not signed in to ${this.chat.name}. Run \`npm run login\` first.`);
    }
    await this.waitForHumanCheck();
    try {
      await this.page.locator(this.sel.input).first().waitFor({ state: 'visible', timeout: 45_000 });
      await this.throwIfOutOfImages();
    } catch (error) {
      if (error instanceof DailyLimitError) throw error;
      throw new NotLoggedInError(`${this.chat.name} chat input not found. Either you are not signed in (run \`npm run login\`), a bot check is shown, or the page changed (update "selectors" in config.json).`);
    }
    // Some sites (ChatGPT) also show the chat box when logged out, but without
    // image generation. A visible "Log in" button means the session is missing.
    if (this.sel.loggedOutIndicator && await this.page.locator(this.sel.loggedOutIndicator).first().isVisible().catch(() => false)) {
      throw new NotLoggedInError(`${this.chat.name} shows a "Log in" button: the browser profile is not signed in. Run \`npm run login\` and finish signing in before closing Chrome.`);
    }
  }

  /**
   * Some sites show a "verify you are human" page (Cloudflare). We do NOT try to
   * get around it: the script pauses and waits for a person to solve it in the
   * Chrome window, then continues. Unattended runs stop being unattended here.
   */
  async waitForHumanCheck() {
    if (!this.chat.humanCheck) return; // only sites that use such a check (ChatGPT)
    const isCheckShown = async () => {
      const title = await this.page.title().catch(() => '');
      return /just a moment|verify you are human|attention required/i.test(title)
        || this.page.frames().some((frame) => frame.url().includes('challenges.cloudflare.com'));
    };
    await this.page.waitForTimeout(3_000); // the check page appears shortly after loading
    if (!(await isCheckShown())) return;

    const waitMinutes = this.chat.humanCheckWaitMinutes ?? 30;
    log.warn(`${this.chat.name} shows a "verify you are human" check. Please solve it in the Chrome window. Waiting up to ${waitMinutes} minutes ...`);
    const deadline = Date.now() + waitMinutes * 60_000;
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(5_000);
      if (!(await isCheckShown())) {
        log.info('  human check solved, continuing.');
        return;
      }
    }
    throw new NotLoggedInError(`The "verify you are human" check was not solved within ${waitMinutes} minutes; stopping.`);
  }

  /**
   * Gemini shows a banner (not an answer) when the account is out of images:
   * "You're out of images for now. Images will be available again on Dec 3 at 1:13 PM."
   * Read it from the page, including the exact time, so the run can sleep until then.
   */
  async throwIfOutOfImages() {
    if (!this.chat.outOfImagesPattern) return;
    const text = await this.page.locator('body').innerText({ timeout: 2_000 }).catch(() => '');
    const match = text.match(new RegExp(this.chat.outOfImagesPattern, 'i'));
    if (!match) return;
    const line = text.slice(match.index, match.index + 160).replace(/\s+/g, ' ').trim();
    throw new DailyLimitError(line, parseResetTime(line));
  }

  async attachImage(filePath) {
    // We put the file straight into the page's hidden <input type=file> instead of
    // clicking through the OS file dialog, which automation cannot control well.
    // On Gemini that input only exists after opening the "Upload & tools" menu.
    if (this.chat.attachOpensMenu) await this.page.locator(this.sel.toolsMenuButton).first().click();
    const inputs = this.page.locator(this.sel.imageFileInput);
    await inputs.first().waitFor({ state: 'attached', timeout: 10_000 });

    // A page can have several hidden file inputs (ChatGPT also has one for the
    // mobile camera). Try them one by one, camera/mobile ones last, until the
    // image really shows up in the message box.
    const ids = await inputs.evaluateAll((elements) => elements.map((el) => el.id || ''));
    const order = ids.map((id, index) => ({ index, last: /camera|mobile/i.test(id) }))
      .sort((a, b) => Number(a.last) - Number(b.last))
      .map(({ index }) => index);
    // "{file}" in the selector is replaced by the file name (ChatGPT uses it as the thumbnail's alt text).
    const previewSelector = this.sel.attachmentPreview?.replaceAll('{file}', path.basename(filePath));

    let attached = false;
    for (const index of order) {
      await inputs.nth(index).setInputFiles(filePath);
      if (!previewSelector) { await this.page.waitForTimeout(3_000); attached = true; break; }
      attached = await this.page.locator(previewSelector).first()
        .waitFor({ state: 'visible', timeout: 10_000 }).then(() => true, () => false);
      if (attached) break;
    }
    if (this.chat.attachOpensMenu) await this.page.keyboard.press('Escape'); // close the menu
    if (!attached) throw new Error('the reference image did not appear in the message box');

    // The site uploads the image to its server after attaching. Sending before
    // that finishes sends the message WITHOUT the image, so wait for it.
    if (this.sel.uploadBusy) {
      await waitUntil(async () => (await this.page.locator(this.sel.uploadBusy).count()) === 0, 60_000, 'the reference image upload did not finish');
    }
    await this.page.waitForTimeout((this.chat.uploadSettleSec ?? 0) * 1000);
  }

  /** Gemini only: switch the chat to "Create image" mode, so it always answers with an image. */
  async selectImageTool() {
    const menuItems = this.page.locator(this.sel.toolsMenuItem);
    const imageItem = menuItems.filter({ hasText: this.chat.imageToolName }).filter({ visible: true }).first();

    // The menu has a closing animation. Clicking the button while the previous menu
    // is still closing does nothing, so wait until it is gone, then retry the click
    // until the menu really opens.
    await menuItems.first().waitFor({ state: 'hidden', timeout: 5_000 }).catch(() => {});
    for (let attempt = 1; attempt <= 3; attempt++) {
      await this.page.locator(this.sel.toolsMenuButton).first().click({ timeout: 15_000 });
      const opened = await imageItem.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true, () => false);
      if (opened) break;
      if (attempt === 3) throw new Error(`"${this.chat.imageToolName}" menu item did not appear`);
      await this.page.keyboard.press('Escape');
      await this.page.waitForTimeout(1_000);
    }
    // Gemini greys out "Create image" when the account is out of images. That is
    // the daily limit (not a broken page), so report it as such.
    const disabled = await imageItem.evaluate((el) => el.matches('[aria-disabled="true"], .disabled')
      || !!el.querySelector('.disabled, [aria-disabled="true"]')).catch(() => false);
    if (disabled) {
      await this.page.keyboard.press('Escape');
      throw new DailyLimitError(`"${this.chat.imageToolName}" is disabled: the account is out of images for now`);
    }
    await imageItem.click({ timeout: 10_000 });
    await this.page.locator(this.sel.imageToolActive).first().waitFor({ state: 'visible', timeout: 10_000 });
  }

  /**
   * Generates one image and saves it as `<outBase>.<ext>`. Returns the file path.
   * Throws DailyLimitError, NotLoggedInError or a plain Error.
   */
  async generate(prompt, outBase, referenceImagePath) {
    await this.newChat();
    if (referenceImagePath) await this.step('attach reference image', () => this.attachImage(referenceImagePath));
    if (this.chat.useImageTool) await this.step(`select "${this.chat.imageToolName}"`, () => this.selectImageTool());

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

    const deadline = Date.now() + this.chat.responseTimeoutSec * 1000;
    let idleSince = null;
    while (Date.now() < deadline) {
      await this.page.waitForTimeout(2_000);

      // ChatGPT shows a blurry preview that sharpens while it draws, so only take
      // the image once the answer is finished (no "Stop" button any more).
      const busy = await this.page.locator(this.sel.stopButton).first().isVisible().catch(() => false);
      const image = this.page.locator(this.sel.generatedImage).last();
      if (!busy && await image.count() > 0 && await isLoaded(image)) {
        await this.page.waitForTimeout((this.chat.imageSettleSec ?? 0) * 1000); // ChatGPT: let the final image settle
        return this.saveImage(image, outBase);
      }

      // innerText may start with a hidden screen-reader label ("Gemini said"); drop it.
      const answer = (await this.page.locator(this.sel.modelResponse).last().innerText({ timeout: 1_000 }).catch(() => ''))
        .replace(new RegExp(`^\\s*${this.chat.name} said\\s*`, 'i'), '');
      if (this.limitPattern.test(answer)) throw new DailyLimitError(answer.trim().slice(0, 300));
      await this.throwIfOutOfImages();

      // The answer finished, but with text only (refusal, question, error, ...).
      if (!busy && answer.trim()) {
        idleSince ??= Date.now();
        if (Date.now() - idleSince > (this.chat.textOnlyAnswerSec ?? 20) * 1000) throw new Error(`${this.chat.name} answered without an image: ${answer.trim().slice(0, 200)}`);
      } else {
        idleSince = null;
      }
    }
    throw new Error(`No image after ${this.chat.responseTimeoutSec}s`);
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
    // Preferred: the site's own download button (full resolution).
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

/**
 * Parses "available again on Dec 3 at 1:13 PM" into a Date (local time of this
 * computer, which is also the browser's time zone). Returns null if not found.
 */
export function parseResetTime(text, now = new Date()) {
  const match = text.match(/on ([A-Z][a-z]{2,8})\.? (\d{1,2}),? at (\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!match) return null;
  const [, monthName, day, hour, minute, ampm] = match;
  const month = new Date(`${monthName} 1, 2000`).getMonth();
  if (Number.isNaN(month)) return null;
  let hours = Number(hour) % 12;
  if (/pm/i.test(ampm)) hours += 12;
  const reset = new Date(now.getFullYear(), month, Number(day), hours, Number(minute));
  // "Jan 2" seen on Dec 31 means next year.
  if (reset < now - 24 * 3600_000) reset.setFullYear(reset.getFullYear() + 1);
  return reset;
}
