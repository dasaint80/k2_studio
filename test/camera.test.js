import test from 'node:test';
import assert from 'node:assert/strict';
import { Fmp4Retimer } from '../src/camera.js';

const box = (type, ...parts) => {
  const body = Buffer.concat(parts);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + body.length);
  head.write(type, 4, 'ascii');
  return Buffer.concat([head, body]);
};
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };

// mdhd v0: version/flags, creation, modification, timescale, duration, lang, pre_defined
const init = () => box('moov', box('trak', box('mdia', box('mdhd', u32(0), u32(0), u32(0), u32(90000), u32(0), u32(0)))));
// moof with tfhd (flag 0x8 default duration), tfdt v0, trun with 1 sample (flags 0)
const frag = (tfdt) => Buffer.concat([
  box('moof', box('traf',
    box('tfhd', u32(0x8), u32(1), u32(91)),
    box('tfdt', u32(0), u32(tfdt)),
    box('trun', u32(0), u32(1)))),
  box('mdat', Buffer.from('x')),
]);

test('init segment timescale becomes 1000', () => {
  const out = new Fmp4Retimer().process(init());
  assert.equal(out.indexOf('mdhd') > 0, true);
  assert.equal(out.readUInt32BE(out.indexOf('mdhd') + 4 + 12), 1000);
});

test('fragments are re-timed from the wall clock', () => {
  let t = 0;
  const r = new Fmp4Retimer({ now: () => t });
  r.process(init());
  const times = [];
  for (let i = 0; i < 4; i++) {
    const out = r.process(frag(i * 91)); // camera says 91 ticks @90 kHz (~1 ms) per frame
    const tfdt = out.indexOf('tfdt');
    const tfhd = out.indexOf('tfhd');
    times.push({ tfdt: out.readUInt32BE(tfdt + 8), dur: out.readUInt32BE(tfhd + 12) });
    t += 240; // frames really arrive every 240 ms (~4 fps)
  }
  assert.deepEqual(times.map((x) => x.tfdt), [0, 250, 490, 730]);
  assert.deepEqual(times.slice(1).map((x) => x.dur), [240, 240, 240]);
});

test('retimeStream regroups an HTTP byte stream split at odd places', async () => {
  const { retimeStream } = await import('../src/camera.js');
  let t = 0;
  const s = retimeStream({ now: () => (t += 250) });
  const all = Buffer.concat([init(), frag(0), frag(91), frag(182)]);
  const outs = [];
  s.on('data', (d) => outs.push(d));
  for (let i = 0; i < all.length; i += 7) s.write(all.subarray(i, i + 7)); // 7-byte chunks
  s.end();
  await new Promise((r) => s.on('end', r));
  assert.equal(outs.length, 4); // init + 3 fragments
  const tfdts = outs.slice(1).map((o) => o.readUInt32BE(o.indexOf('tfdt') + 8));
  assert.deepEqual(tfdts, [0, 250, 500]);
});

test('scaleStl scales uniformly and sets the model on the bed', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { scaleStl, stlSize } = await import('../src/slicer.js');
  // 20 mm cube floating at z=10..30
  const tri = (...p) => p;
  const v = [[0,0,10],[20,0,10],[20,20,10],[0,20,10],[0,0,30],[20,0,30],[20,20,30],[0,20,30]];
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const b = Buffer.alloc(84 + f.length * 50); b.writeUInt32LE(f.length, 80);
  f.forEach((t, i) => t.forEach((vi, k) => v[vi].forEach((c, a) => b.writeFloatLE(c, 84 + i * 50 + 12 + k * 12 + a * 4))));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k2s-'));
  fs.writeFileSync(path.join(dir, 'c.stl'), b);
  scaleStl(path.join(dir, 'c.stl'), path.join(dir, 'h.stl'), 0.5);
  assert.deepEqual(stlSize(path.join(dir, 'h.stl')), [10, 10, 10]);
  const out = fs.readFileSync(path.join(dir, 'h.stl'));
  let minZ = Infinity; for (let i = 0; i < f.length; i++) for (let k = 0; k < 3; k++) minZ = Math.min(minZ, out.readFloatLE(84 + i * 50 + 12 + k * 12 + 8));
  assert.equal(minZ, 0);
  fs.rmSync(dir, { recursive: true });
});
