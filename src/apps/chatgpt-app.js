import { AppWorker, hasLabel, labelStartsWith } from './app-worker.js';
import { setClipboardImage, setClipboardText, clearClipboard, saveClipboardImage } from '../desktop/index.js';

/**
 * Drives the ChatGPT desktop app. Its window is a web page, so every control
 * has a readable label ("New chat", "Send", "Copy image", ...).
 */
export class ChatGPTAppWorker extends AppWorker {
  static DEFAULT_LABELS = {
    composer: 'Ask ChatGPT',           // the message box of a plain new chat (Chat mode, no project)
    newChat: 'New chat',               // button inside a conversation
    home: 'Home',                      // fallback to reach a new chat
    chatMode: 'Chat',                  // Chat / Work mode toggles
    workMode: 'Work',
    leaveProject: "Don't work in a project",
    removeAttachmentPrefix: 'Remove ', // "Remove image(4).png"
    send: 'Send',
    sentMarker: 'You said:',           // heading above our message once it is sent
    answerMarker: 'ChatGPT said:',     // heading above the answer
    copyAnswer: 'Copy',                // copy button under a finished text answer
    stop: 'Stop',                      // exists while ChatGPT is working
    busyPrefix: 'Play Snake',          // "Play Snake while your image is generating"
    copyImage: 'Copy image',
  };

  async send(prompt, carName, referencePng) {
    const { app, labels } = this;
    await app.activate();
    // Close whatever may still be open on top (image viewer, menu) from an
    // earlier attempt; it would hide the buttons below.
    await app.pressEscape();

    // 1. A fresh chat. "New chat" exists inside a conversation, "Home" always.
    //    (Wait for them: a closing viewer still hides them for a moment.)
    //    Ready = a message box and no earlier conversation on screen.
    let state = await this.waitUntil('the app\'s main screen', 5000, async () => {
      const current = await app.state();
      return (hasLabel(current, labels.newChat) || hasLabel(current, labels.home)) && current;
    });
    await app.click(hasLabel(state, labels.newChat) ? labels.newChat : labels.home);
    state = await this.waitUntil('a new chat', 10_000, async () => {
      const current = await app.state();
      return current.some((item) => item.role === 'AXTextArea') && !hasLabel(current, labels.sentMarker) && current;
    });

    // 2. Chat mode (not Work), outside any project. Inside a project the box is
    //    called "New chat in <project>"; in Work mode it has another name.
    const workOn = (current) => {
      const toggle = current.find((item) => item.role === 'AXCheckBox' && item.label === labels.workMode);
      return toggle && Number(toggle.value) === 1;
    };
    if (workOn(state)) {
      await app.click(labels.chatMode);
      state = await this.waitUntil('Chat mode', 5000, async () => {
        const current = await app.state();
        return !workOn(current) && current;
      }).catch(() => app.state());
    }
    if (hasLabel(state, labels.leaveProject)) {
      await app.click(labels.leaveProject);
      state = await this.waitUntil('leaving the project', 5000, async () => {
        const current = await app.state();
        return this.composer(current) && current;
      }).catch(() => app.state());
    }
    if (!this.composer(state)) {
      const box = state.find((item) => item.role === 'AXTextArea');
      throw new Error(`ChatGPT: expected the "${labels.composer}" box (Chat mode, no project), found "${box?.label ?? 'none'}"`);
    }

    // 3. Empty the box: the app keeps unsent drafts, text AND attachments.
    for (let i = 0; i < 10; i++) {
      const removeButtons = labelStartsWith(state, labels.removeAttachmentPrefix);
      if (!removeButtons.length) break;
      await app.click(removeButtons[0].label);
      state = await this.waitUntil('the attachment to be removed', 5000, async () => {
        const current = await app.state();
        return labelStartsWith(current, labels.removeAttachmentPrefix).length < removeButtons.length && current;
      });
    }
    await app.click(labels.composer);
    await app.selectAll();
    await app.backspace();

    // 4. Reference image, then the prompt. Each paste is checked.
    await setClipboardImage(referencePng);
    await app.paste();
    await this.waitUntil('the reference image to attach', 20_000, async () => {
      state = await app.state();
      return labelStartsWith(state, labels.removeAttachmentPrefix).length === 1;
    });
    await setClipboardText(prompt);
    await app.paste();
    await this.waitUntil('the prompt to appear in the message box', 10_000, async () => {
      state = await app.state();
      return this.composer(state)?.value?.includes(carName) && hasLabel(state, labels.send);
    });

    // 5. Send, and make sure it was sent.
    await app.click(labels.send);
    await this.waitUntil('the message to be sent', 20_000, async () => {
      state = await app.state();
      return hasLabel(state, labels.sentMarker);
    });
  }

  async waitForAnswer(prompt) {
    const { labels } = this;
    const { responseTimeoutSec, textOnlyAnswerSec } = this.settings;
    let idleSince = null;
    await this.waitUntil('the image', responseTimeoutSec * 1000, async () => {
      const state = await this.app.state();
      if (hasLabel(state, labels.copyImage)) return true;

      // Finished without an image (error message, refusal, limit)? "Stop" and the
      // Snake game only exist while it is still working. Between the two, the page
      // is briefly empty, so only trust "finished" after it stays so for a while.
      const busy = hasLabel(state, labels.stop) || labelStartsWith(state, labels.busyPrefix).length > 0;
      const answered = hasLabel(state, labels.answerMarker) && hasLabel(state, labels.copyAnswer);
      if (busy || !answered) { idleSince = null; return false; }
      idleSince ??= Date.now();
      if (Date.now() - idleSince >= textOnlyAnswerSec * 1000) this.failWithText(this.answerText(state, prompt));
      return false;
    }, 1000);
  }

  async copyImage(pngPath) {
    const { app } = this;
    await app.activate();
    await clearClipboard();
    await app.click(this.labels.copyImage); // scrolls it into view first
    await this.waitUntil('the image on the clipboard', 10_000, () => saveClipboardImage(pngPath), 500);
    return pngPath;
  }
}
