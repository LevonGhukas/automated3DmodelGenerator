import { AppWorker, pause, hasLabel, labelStartsWith } from './app-worker.js';
import { setClipboardImage, setClipboardText, clearClipboard, saveClipboardImage } from '../mac/macos.js';

/**
 * Drives the ChatGPT desktop app (com.openai.codex). Its window is a web page,
 * so every control has a readable label ("New chat", "Send", "Copy image", ...).
 */
export class ChatGPTAppWorker extends AppWorker {
  async send(prompt, carName, referencePng) {
    const { app } = this;
    const composer = this.settings.composerLabel; // "Ask ChatGPT"
    await app.activate();

    // 1. A fresh chat. "New chat" exists inside a conversation, "Home" always.
    let state = await app.state();
    await app.click(hasLabel(state, 'New chat') ? 'New chat' : 'Home');
    await pause(1500);
    state = await app.state();

    // 2. Chat mode (not Work), outside any project. Inside a project the box is
    //    called "New chat in <project>"; in Work mode it has another name.
    const work = state.find((item) => item.role === 'AXCheckBox' && item.label === 'Work');
    if (work && Number(work.value) === 1) {
      await app.click('Chat');
      await pause(1000);
      state = await app.state();
    }
    if (hasLabel(state, "Don't work in a project")) {
      await app.click("Don't work in a project");
      await pause(1000);
      state = await app.state();
    }
    if (!state.some((item) => item.role === 'AXTextArea' && item.label === composer)) {
      const box = state.find((item) => item.role === 'AXTextArea');
      throw new Error(`ChatGPT: expected the "${composer}" box (Chat mode, no project), found "${box?.label ?? 'none'}"`);
    }

    // 3. Empty the box: the app keeps unsent drafts, text AND attachments.
    for (let i = 0; i < 10; i++) {
      const removeButtons = labelStartsWith(state, 'Remove ');
      if (!removeButtons.length) break;
      await app.click(removeButtons[0].label);
      await pause(700);
      state = await app.state();
    }
    await app.click(composer);
    await app.selectAll();
    await app.backspace();

    // 4. Reference image, then the prompt. Each paste is checked.
    await setClipboardImage(referencePng);
    await app.paste();
    await this.waitUntil('the reference image to attach', 20_000, async () => {
      state = await app.state();
      return labelStartsWith(state, 'Remove ').length === 1;
    });
    await setClipboardText(prompt);
    await app.paste();
    await this.waitUntil('the prompt to appear in the message box', 10_000, async () => {
      state = await app.state();
      const box = state.find((item) => item.role === 'AXTextArea' && item.label === composer);
      return box?.value?.includes(carName) && hasLabel(state, 'Send');
    });

    // 5. Send, and make sure it was sent.
    await app.click('Send');
    await this.waitUntil('the message to be sent', 20_000, async () => {
      state = await app.state();
      return hasLabel(state, 'You said:');
    });
  }

  async waitForAnswer(prompt) {
    const { responseTimeoutSec, textOnlyAnswerSec } = this.settings;
    let idleSince = null;
    await this.waitUntil('the image', responseTimeoutSec * 1000, async () => {
      const state = await this.app.state();
      if (hasLabel(state, 'Copy image')) return true;

      // Finished without an image (error message, refusal, limit)? "Stop" and the
      // Snake game only exist while it is still working. Between the two, the page
      // is briefly empty, so only trust "finished" after it stays so for a while.
      const busy = hasLabel(state, 'Stop') || labelStartsWith(state, 'Play Snake').length > 0;
      const answered = hasLabel(state, 'ChatGPT said:') && hasLabel(state, 'Copy');
      if (busy || !answered) { idleSince = null; return false; }
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= textOnlyAnswerSec * 1000) this.failWithText(this.answerText(state, prompt));
      return false;
    }, 3000);
  }

  async copyImage(pngPath) {
    const { app } = this;
    await app.activate();
    await clearClipboard();
    await app.click('Copy image'); // scrolls it into view first
    await this.waitUntil('the image on the clipboard', 10_000, () => saveClipboardImage(pngPath), 500);
    return pngPath;
  }
}
