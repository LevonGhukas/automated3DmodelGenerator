import fs from 'node:fs';
import { chromium } from 'playwright';
import { resolveFromRoot } from './config.js';
import { log } from './log.js';

/** The provider said its image limit is used up. Not counted as a car failure. */
export class DailyLimitError extends Error {}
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
    try {
      await this.page.locator(this.sel.input).first().waitFor({ state: 'visible', timeout: 45_000 });
    } catch {
      throw new NotLoggedInError(`${this.chat.name} chat input not found. Either you are not signed in (run \`npm run login\`), a bot check is shown, or the page changed (update "selectors" in config.json).`);
    }
  }

  async attachImage(filePath) {
    // We put the file straight into the page's hidden <input type=file> instead of
    // clicking through the OS file dialog, which automation cannot control well.
    // On Gemini that input only exists after opening the "Upload & tools" menu.
    if (this.chat.attachOpensMenu) await this.page.locator(this.sel.toolsMenuButton).first().click();
    const input = this.page.locator(this.sel.imageFileInput).first();
    await input.waitFor({ state: 'attached', timeout: 10_000 });
    await input.setInputFiles(filePath);
    if (this.chat.attachOpensMenu) await this.page.keyboard.press('Escape'); // close the menu
    if (this.sel.attachmentPreview) {
      await this.page.locator(this.sel.attachmentPreview).first().waitFor({ state: 'visible', timeout: 30_000 });
    } else {
      await this.page.waitForTimeout(3_000); // no preview selector known: give the upload a moment
    }
  }

  /** Gemini only: switch the chat to "Create image" mode, so it always answers with an image. */
  async selectImageTool() {
    const menuItems = this.page.locator(this.sel.toolsMenuItem);
    const imageItem = menuItems.filter({ hasText: this.chat.imageToolName }).first();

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
        await this.page.waitForTimeout(2_000); // let the final image settle
        return this.saveImage(image, outBase);
      }

      // innerText may start with a hidden screen-reader label ("Gemini said"); drop it.
      const answer = (await this.page.locator(this.sel.modelResponse).last().innerText({ timeout: 1_000 }).catch(() => ''))
        .replace(new RegExp(`^\\s*${this.chat.name} said\\s*`, 'i'), '');
      if (this.limitPattern.test(answer)) throw new DailyLimitError(answer.trim().slice(0, 300));

      // The answer finished, but with text only (refusal, question, error, ...).
      if (!busy && answer.trim()) {
        idleSince ??= Date.now();
        if (Date.now() - idleSince > 20_000) throw new Error(`${this.chat.name} answered without an image: ${answer.trim().slice(0, 200)}`);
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
