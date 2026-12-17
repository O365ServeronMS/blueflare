// Writes a quality-11 brotli `<file>.br` beside every JS/CSS file of at least
// 1 KB under the given directory (default `.next/static`). Runs in the Docker
// build after `next build`; src/server/cluster.mjs serves these to br clients.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const root = path.resolve(process.argv[2] || ".next/static");
let files = 0;
let raw = 0;
let packed = 0;
const walk = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (!/\.(js|css)$/.test(entry.name)) continue;
    const body = fs.readFileSync(full);
    if (body.length < 1024) continue;
    const out = zlib.brotliCompressSync(body, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
        [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length
      }
    });
    fs.writeFileSync(`${full}.br`, out);
    files += 1;
    raw += body.length;
    packed += out.length;
  }
};
walk(root);
console.log(`precompress-static: ${files} files, ${Math.round(raw / 1024)} KB -> ${Math.round(packed / 1024)} KB br`);
