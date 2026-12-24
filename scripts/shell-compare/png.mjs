// Read the pixels of a PNG as a browser's screenshot or a screen capture writes it (8 bits a
// channel, RGB or RGBA, not interlaced), and tell two pictures apart by one number.
//
//   node png.mjs <a.png> <b.png>     each picture's size and how far apart they are

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** `{ width, height, channels, pixels }` of the PNG in `bytes`; throws for a form it does not read. */
export function decodePng(bytes) {
  if (!bytes.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG');
  let width = 0;
  let height = 0;
  let channels = 0;
  const data = [];
  for (let at = 8; at < bytes.length; ) {
    const length = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const body = bytes.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const [depth, colour, , , interlace] = body.subarray(8);
      channels = { 2: 3, 6: 4 }[colour] ?? 0;
      if (depth !== 8 || channels === 0 || interlace !== 0) {
        throw new Error(
          `a PNG form this reader does not take: depth ${depth}, colour type ${colour}, interlace ${interlace}`,
        );
      }
    } else if (type === 'IDAT') data.push(body);
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [a, b, c] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        predicted = a <= b && a <= c ? left : b <= c ? up : upLeft;
      } else if (filter !== 0) throw new Error(`no PNG filter ${filter}`);
      pixels[y * stride + x] = (line[x] + predicted) & 0xff;
    }
  }
  return { width, height, channels, pixels };
}

/**
 * How far two pictures of one size are apart: the mean absolute difference per colour channel
 * (0 to 255, alpha left out), and the share of pixels that differ at all. `null` when their
 * sizes differ.
 */
export function pictureDifference(a, b) {
  if (a.width !== b.width || a.height !== b.height) return null;
  let sum = 0;
  let changed = 0;
  for (let pixel = 0; pixel < a.width * a.height; pixel++) {
    let apart = 0;
    for (let channel = 0; channel < 3; channel++) {
      apart += Math.abs(
        a.pixels[pixel * a.channels + channel] - b.pixels[pixel * b.channels + channel],
      );
    }
    sum += apart;
    if (apart > 0) changed++;
  }
  const count = a.width * a.height;
  return { meanPerChannel: sum / (3 * count), changedShare: changed / count };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [a, b] = process.argv.slice(2).map((file) => decodePng(readFileSync(file)));
  console.log(
    JSON.stringify({
      a: `${a.width}x${a.height}`,
      b: `${b.width}x${b.height}`,
      difference: pictureDifference(a, b),
    }),
  );
}
