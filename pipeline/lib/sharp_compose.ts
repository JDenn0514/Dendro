import sharp, { type OverlayOptions } from 'sharp';

import { APP_PX, SHEET_COLUMNS, type Compose } from './intake_images.ts';

const LABEL_HEIGHT = 22;

/** One contact sheet, with the look of the eval: a yellow code on a black bar above each photo. */
export const sharpCompose: Compose = async (tiles, out) => {
  const parts: OverlayOptions[] = [];
  for (const [i, tile] of tiles.entries()) {
    const left = (i % SHEET_COLUMNS) * APP_PX;
    const top = Math.floor(i / SHEET_COLUMNS) * APP_PX;
    const image = await sharp(tile.file)
      .resize({ width: APP_PX, height: APP_PX - LABEL_HEIGHT, fit: 'contain', background: '#222' })
      .toBuffer();
    const label = Buffer.from(
      `<svg width="${APP_PX}" height="${LABEL_HEIGHT}"><rect width="100%" height="100%" fill="#000"/>`
      + `<text x="6" y="16" font-size="15" fill="#ff0" font-family="Arial">${tile.label}</text></svg>`,
    );
    parts.push({ input: label, left, top }, { input: image, left, top: top + LABEL_HEIGHT });
  }
  const rows = Math.ceil(tiles.length / SHEET_COLUMNS);
  await sharp({
    create: { width: SHEET_COLUMNS * APP_PX, height: rows * APP_PX, channels: 3, background: '#111' },
  })
    .composite(parts)
    .jpeg({ quality: 78 })
    .toFile(out);
};
