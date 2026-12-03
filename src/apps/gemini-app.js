import { AppWorker, pause, hasLabel } from './app-worker.js';
import { setClipboardImage, setClipboardText, clearClipboard, saveClipboardImage } from '../desktop/index.js';

/**
 * Drives the Gemini desktop app. On macOS it is a native app: most buttons have
 * only a tooltip as label ("Good response", "Copy response"), and the generated
 * image has no label at all, so it is found by its position (right above the
 * answer's button bar) and copied with right-click > Copy Image.
 */
export class GeminiAppWorker extends AppWorker {
  static DEFAULT_LABELS = {
    composer: 'Ask Gemini',
    newChatMenu: ['File', 'New Chat'], // menu bar path to a new chat ...
    newChatButton: '',                 // ... or a button label instead (e.g. on Windows)
    send: 'Submit',                    // the send arrow
    answerDone: 'Copy response',       // in the answer's button bar, once the answer is complete
    answerBar: 'Good response',        // a button of that bar, used to locate the image above it
    copyImageMenuItem: 'Copy Image',   // in the image's right-click menu
  };

  async send(prompt, carName, referencePng) {
    const { app, labels } = this;
    await app.activate();

    // 1. A fresh chat (this also clears an unsent draft).
    if (labels.newChatButton) await app.click(labels.newChatButton);
    else await app.menu(...labels.newChatMenu);
    let state = await this.waitUntil('a new chat', 10_000, async () => {
      const current = await app.state();
      return this.composer(current) && !hasLabel(current, labels.answerDone) && current;
    });

    // An unsent draft survives "New Chat": empty the text, and remove leftover
    // attachments. Their remove button (x) is drawn only while the mouse is
    // over the thumbnail and is invisible to the accessibility API, so hover,
    // then click where it appears (right edge, middle).
    await app.click(labels.composer);
    await app.selectAll();
    await app.backspace();
    for (let i = 0; i < 5; i++) {
      const attachment = state.find((item) => item.role === 'AXImage' && item.label);
      if (!attachment) break;
      const box = await app.pos(attachment.label);
      await app.hover(box.x + box.w / 2, box.y + box.h / 2);
      await pause(300);
      await app.clickAt(box.x + box.w - 18, box.y + box.h / 2);
      state = await this.waitUntil('the leftover attachment to be removed', 3000, async () => {
        const current = await app.state();
        return !current.some((item) => item.role === 'AXImage' && item.label === attachment.label) && current;
      });
    }

    // 2. Reference image, then the prompt. Each paste is checked.
    await setClipboardImage(referencePng);
    await app.paste();
    await this.waitUntil('the reference image to attach', 20_000, async () => {
      state = await app.state();
      return state.filter((item) => item.role === 'AXImage').length === 1;
    });
    await setClipboardText(prompt);
    await app.paste();
    await this.waitUntil('the prompt to appear in the message box', 10_000, async () => {
      state = await app.state();
      return this.composer(state)?.value?.includes(carName);
    });

    // 3. Send, and make sure the box emptied (= sent). Gemini ignores the send
    //    button while it is still processing the attached image, so press it
    //    again every 2 s until it goes (sending an empty box does nothing).
    let lastPress = 0;
    await this.waitUntil('the message to be sent', 15_000, async () => {
      state = await app.state();
      const box = this.composer(state);
      if (box && !box.value?.includes(carName)) return true;
      if (Date.now() - lastPress >= 2000) {
        if (hasLabel(state, labels.send)) await app.click(labels.send);
        else await app.pressReturn();
        lastPress = Date.now();
      }
      return false;
    });
  }

  async waitForAnswer() {
    // The answer's button bar appears when the answer is complete, whether it
    // holds an image or only text.
    await this.waitUntil('the answer', this.settings.responseTimeoutSec * 1000, async () => {
      const state = await this.app.state();
      return hasLabel(state, this.labels.answerDone);
    }, 1000);
    await pause(500); // let the image finish drawing
  }

  async copyImage(pngPath, prompt) {
    const { app, labels } = this;
    await app.activate();
    await clearClipboard();

    // The image sits right above the answer's button bar. Try a few heights,
    // because a short text line may sit between the image and the bar.
    // (Mac positions are in points; Windows in pixels, where the offsets are
    // still inside a typical image at 100-150% display scaling.)
    const bar = await app.pos(labels.answerBar);
    for (const offset of [120, 220, 320]) {
      await app.clickAt(bar.x + 200, bar.y - offset, { right: true });
      // The menu takes a moment to open; poll for its "Copy Image" item.
      const copied = await this.waitUntil('the Copy Image menu item', 1500, () => app.menuItem(labels.copyImageMenuItem).then(() => true, () => false), 150)
        .catch(() => false);
      if (!copied) {
        await app.pressEscape(); // a text menu (or none) opened: not on the image
        continue;
      }
      const saved = await this.waitUntil('the image on the clipboard', 10_000, () => saveClipboardImage(pngPath), 500)
        .catch(() => false);
      if (saved) return pngPath;
    }

    // No image found: read what Gemini wrote (usage limit? refusal?).
    this.failWithText(this.answerText(await app.state(), prompt));
  }
}
