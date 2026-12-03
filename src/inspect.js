import { createDesktopApp, listWindows, shutdownDesktop, platformKey } from './desktop/index.js';
import { appSettings } from './run-apps.js';

/**
 * Prints what the script "sees" in a desktop app: every labelled control and
 * text, in screen order. Used to fill in or fix the labels in config.json when
 * an app looks different (another system, an app update).
 *   npm run inspect -- chatgpt     one app (uses its settings from config.json)
 *   npm run inspect                all open windows and their process names
 */
export async function inspect(config, appKey) {
  try {
    if (!appKey) {
      const windows = await listWindows();
      console.log(windows || 'Listing windows is only available on Windows. Usage: npm run inspect -- chatgpt | gemini');
      return;
    }
    const appConfig = config.apps[appKey];
    if (!appConfig) throw new Error(`Unknown app "${appKey}". Use one of: ${Object.keys(config.apps).filter((key) => typeof config.apps[key] === 'object').join(', ')}`);
    const settings = appSettings(appConfig);
    console.log(`${settings.name} on ${platformKey}, settings: ${JSON.stringify(appConfig[platformKey] ?? {})}\n`);

    const app = createDesktopApp(settings);
    const started = Date.now();
    const state = await app.state();
    for (const item of state) {
      if (item.role === 'AXStaticText') console.log(`  text      | ${item.text.replace(/\s+/g, ' ').slice(0, 100)}`);
      else console.log(`  ${item.role.padEnd(14)} | ${item.label}${item.value !== undefined ? `  (value: ${JSON.stringify(String(item.value).slice(0, 60))})` : ''}`);
    }
    console.log(`\n${state.length} items, read in ${Date.now() - started} ms.`);
  } finally {
    shutdownDesktop();
  }
}
