// Generates the synthetic source images served by fakeUpstream.js at GET /img/<name>.
// Run once from backend/: `node testkit/images/generate.mjs`; the outputs are committed.
// Colours come from a fixed palette and every image carries its own name, so a screenshot
// shows which asset a card resolved to. No randomness, no network.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const here = path.dirname(fileURLToPath(import.meta.url));
const palette = ['#1f4e79', '#7a2e2e', '#2e6b3a', '#6b4f1d', '#4b2e6b', '#1d5e63', '#7a5c00', '#3a3a3a'];

// name, width, height, format: thumbs are portrait (the /i/m/ variant), posters landscape (/i/d/).
const images = [
  ...palette.map((_, index) => ['thumb-' + String(index + 1).padStart(2, '0'), 120, 180, 'jpg']),
  ...palette.map((_, index) => ['poster-' + String(index + 1).padStart(2, '0'), 320, 180, 'png']),
  ...palette.slice(0, 4).map((_, index) => ['person-' + String(index + 1).padStart(2, '0'), 120, 180, 'jpg'])
];

function svg(label, width, height, colour) {
  const size = Math.round(Math.min(width, height) / 6);
  return Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' +
    '<rect width="100%" height="100%" fill="' + colour + '"/>' +
    '<rect x="6" y="6" width="' + (width - 12) + '" height="' + (height - 12) + '" fill="none" stroke="#ffffff" stroke-width="3"/>' +
    '<text x="50%" y="50%" fill="#ffffff" font-family="sans-serif" font-size="' + size + '" ' +
    'text-anchor="middle" dominant-baseline="middle">' + label + '</text></svg>'
  );
}

for (const [index, [name, width, height, format]] of images.entries()) {
  const image = sharp(svg(name, width, height, palette[index % palette.length]));
  const bytes = format === 'png'
    ? await image.png({ compressionLevel: 9 }).toBuffer()
    : await image.jpeg({ quality: 80 }).toBuffer();
  await writeFile(path.join(here, name + '.' + format), bytes);
}
console.log('wrote ' + images.length + ' images to ' + here);
