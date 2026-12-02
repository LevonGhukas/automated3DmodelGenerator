import { AppWorker, pause, hasLabel } from './app-worker.js';
import { setClipboardImage, setClipboardText, clearClipboard, saveClipboardImage } from '../mac/macos.js';

/**
 * Drives the Gemini desktop app (com.google.GeminiMacOS). It is a native Mac app:
 * most buttons have only a tooltip as label ("Good response", "Copy response"),
 * and the generated image has no label at all, so it is found by its position
 * (right above the answer's button bar) and copied with right-click > Copy Image.
 */
export class GeminiAppWorker extends AppWorker {
  async send(prompt, carName, referencePng) {
    const { app } = this;
    const composer = this.settings.composerLabel; // "Ask Gemini"
    await app.activate();

    // 1. A fresh chat (File > New Chat also clears an unsent draft).
    await app.menu('File', 'New Chat');
    let state = await this.waitUntil('a new chat', 10_000, async () => {
      const current = await app.state();
      return current.some((item) => item.role === 'AXTextArea' && item.label === composer) && !hasLabel(current, 'Copy response') && current;
    });
    if (state.some((item) => item.role === 'AXImage')) throw new Error('Gemini: the new chat already has an attachment');

    await app.click(composer);
    await app.selectAll();
    await app.backspace();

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
      return state.find((item) => item.role === 'AXTextArea' && item.label === composer)?.value?.includes(carName);
    });

    // 3. Send with Return, and make sure the box emptied (= sent).
    await app.pressReturn();
    await this.waitUntil('the message to be sent', 15_000, async () => {
      state = await app.state();
      const box = state.find((item) => item.role === 'AXTextArea' && item.label === composer);
      return box && !box.value?.includes(carName);
    });
  }

  async waitForAnswer() {
    // The answer's button bar ("Good response", "Copy response", ...) appears
    // when the answer is complete, whether it holds an image or only text.
    await this.waitUntil('the answer', this.settings.responseTimeoutSec * 1000, async () => {
      const state = await this.app.state();
      return hasLabel(state, 'Copy response');
    }, 3000);
    await pause(1500); // let the image finish drawing
  }

  async copyImage(pngPath, prompt) {
    const { app } = this;
    await app.activate();
    await clearClipboard();

    // The image sits right above the answer's button bar. Try a few heights,
    // because a short text line may sit between the image and the bar.
    const bar = await app.pos('Good response');
    for (const offset of [120, 220, 320]) {
      await app.clickAt(bar.x + 200, bar.y - offset, { right: true });
      await pause(600);
      try {
        await app.menuItem('Copy Image');
      } catch {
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
