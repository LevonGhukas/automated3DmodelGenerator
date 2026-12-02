import sharp from 'sharp';

/**
 * Turns a Gemini render (car on a plain white background, soft shadow) into a
 * square WebP with a transparent background.
 *
 * How the background and shadow are found (region growing):
 *   - Start from the image border, which is always background.
 *   - Spread to a neighbouring pixel if it is grey (not colourful) and either
 *     almost white, or only a SMALL brightness step away from the current pixel.
 *     A soft shadow fades smoothly, so the fill can walk down its gradient; the
 *     car's outline is a sharp edge (a big step), so the fill stops there.
 *   - Second pass: large near-white areas that are NOT connected to the border
 *     (background seen through the windows) are made transparent as well.
 * Then the result is trimmed to the car, scaled to fit, and centred.
 */
export async function processImage(inputPath, outputPath, options) {
  const {
    size, marginPercent, webpQuality, edgeFeatherPx,
    whiteMinBrightness, shadowMinBrightness, shadowStepTolerance, maxSaturation, holeMinAreaPx,
  } = options;

  const { data, info } = await sharp(inputPath).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info; // 4 channels: RGBA
  const total = width * height;

  // Per-pixel brightness and "greyness", computed once.
  const brightness = new Uint8Array(total);
  const isGrey = new Uint8Array(total);
  for (let pixel = 0; pixel < total; pixel++) {
    const r = data[pixel * 4], g = data[pixel * 4 + 1], b = data[pixel * 4 + 2];
    brightness[pixel] = Math.round((r + g + b) / 3);
    isGrey[pixel] = Math.max(r, g, b) - Math.min(r, g, b) <= maxSaturation ? 1 : 0;
  }

  // Region growing from the border (iterative, with an explicit stack, so a big
  // image cannot overflow the call stack the way recursion would).
  const isBackground = new Uint8Array(total);
  const stack = [];
  const tryAdd = (pixel, fromBrightness) => {
    if (isBackground[pixel] || !isGrey[pixel]) return;
    const value = brightness[pixel];
    const nearlyWhite = value >= whiteMinBrightness;
    // shadowStepTolerance 0 = no shadow walk. Needed for renders without a shadow:
    // on soft car edges the walk would creep into smooth body panels.
    const smoothShadowStep = shadowStepTolerance > 0
      && value >= shadowMinBrightness && Math.abs(value - fromBrightness) <= shadowStepTolerance;
    if (nearlyWhite || smoothShadowStep) { isBackground[pixel] = 1; stack.push(pixel); }
  };
  for (let x = 0; x < width; x++) { tryAdd(x, 255); tryAdd((height - 1) * width + x, 255); }
  for (let y = 0; y < height; y++) { tryAdd(y * width, 255); tryAdd(y * width + width - 1, 255); }
  while (stack.length) {
    const pixel = stack.pop();
    const x = pixel % width;
    const value = brightness[pixel];
    if (x > 0) tryAdd(pixel - 1, value);
    if (x < width - 1) tryAdd(pixel + 1, value);
    if (pixel >= width) tryAdd(pixel - width, value);
    if (pixel < total - width) tryAdd(pixel + width, value);
  }

  // Second pass: enclosed near-white areas (e.g. background through the windows).
  const visited = new Uint8Array(total);
  for (let seed = 0; seed < total; seed++) {
    if (visited[seed] || isBackground[seed] || !isGrey[seed] || brightness[seed] < whiteMinBrightness) continue;
    const component = [seed];
    visited[seed] = 1;
    for (let i = 0; i < component.length; i++) {
      const pixel = component[i];
      const x = pixel % width;
      for (const next of [x > 0 ? pixel - 1 : -1, x < width - 1 ? pixel + 1 : -1, pixel - width, pixel + width]) {
        if (next < 0 || next >= total || visited[next] || isBackground[next]) continue;
        if (isGrey[next] && brightness[next] >= whiteMinBrightness) { visited[next] = 1; component.push(next); }
      }
    }
    if (component.length >= holeMinAreaPx) for (const pixel of component) isBackground[pixel] = 1;
  }

  // Alpha mask: 0 = background, 255 = car.
  const alpha = Buffer.alloc(total);
  for (let pixel = 0; pixel < alpha.length; pixel++) alpha[pixel] = isBackground[pixel] ? 0 : 255;

  // Bounding box of the car, so we can trim the empty space around it.
  let left = width, right = -1, top = height, bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (alpha[y * width + x]) {
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        if (y > bottom) bottom = y;
      }
    }
  }
  if (right < 0) throw new Error('Background removal left nothing: the image may not contain a car.');

  // A slight blur of the mask softens the hard pixel edge (anti-aliasing).
  const softAlpha = edgeFeatherPx > 0
    // extractChannel(0): sharp may return a 1-channel image as 3 channels (sRGB),
    // which would shift every index below; force exactly one byte per pixel.
    ? await sharp(alpha, { raw: { width, height, channels: 1 } }).blur(Math.max(0.3, edgeFeatherPx)).extractChannel(0).raw().toBuffer()
    : alpha;
  for (let pixel = 0; pixel < alpha.length; pixel++) data[pixel * 4 + 3] = softAlpha[pixel];

  // size 0 = keep the original canvas (like the reference image): only the
  // background becomes transparent, no trimming or resizing.
  if (!size) {
    await sharp(data, { raw: { width, height, channels: 4 } })
      .webp({ quality: webpQuality, alphaQuality: 100 })
      .toFile(outputPath);
    return outputPath;
  }

  const inner = Math.round(size * (1 - 2 * marginPercent / 100));
  const car = await sharp(data, { raw: { width, height, channels: 4 } })
    .extract({ left, top, width: right - left + 1, height: bottom - top + 1 })
    .resize(inner, inner, { fit: 'inside' })
    .png()
    .toBuffer();

  const { width: carWidth, height: carHeight } = await sharp(car).metadata();
  const transparent = { r: 0, g: 0, b: 0, alpha: 0 };
  await sharp({ create: { width: size, height: size, channels: 4, background: transparent } })
    .composite([{ input: car, left: Math.round((size - carWidth) / 2), top: Math.round((size - carHeight) / 2) }])
    .webp({ quality: webpQuality, alphaQuality: 100 })
    .toFile(outputPath);

  return outputPath;
}
