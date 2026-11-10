// Re-time the K2 camera's fragmented MP4.
//
// The K2 camera sends ~4 fps but stamps frames as if they were ~1 ms apart on a 90 kHz clock,
// so browsers see a second of video as a few milliseconds and the picture freezes. go2rtc passes
// those timestamps through, so we rewrite them from the wall clock as fragments arrive:
//   init segment : mdhd timescale -> 1000 (milliseconds)
//   each moof    : tfdt = ms since start, sample durations = time since previous fragment
// Expects whole MP4 boxes per message (go2rtc's MSE WebSocket sends init, then moof+mdat pairs).

import { Transform } from 'node:stream';

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'moof', 'traf']);

function eachBox(buf, start, end, cb) {
  let o = start;
  while (o + 8 <= end) {
    const size = buf.readUInt32BE(o);
    if (size < 8 || o + size > end) break;
    const type = buf.toString('ascii', o + 4, o + 8);
    if (cb(type, o, o + size) === false) return;
    if (CONTAINERS.has(type)) eachBox(buf, o + 8, o + size, cb);
    o += size;
  }
}

/**
 * Transform stream for a continuous fMP4 byte stream (HTTP): regroups bytes into
 * [ftyp+moov] and [moof+mdat] units, re-times each with Fmp4Retimer, and passes them on.
 */
export function retimeStream(opts) {
  const retimer = new Fmp4Retimer(opts);
  let pending = Buffer.alloc(0);
  let group = [];
  return new Transform({
    transform(chunk, _enc, done) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      try {
        while (pending.length >= 8) {
          let size = pending.readUInt32BE(0);
          let header = 8;
          if (size === 1) {
            if (pending.length < 16) break;
            size = Number(pending.readBigUInt64BE(8));
            header = 16;
          }
          if (size < header || size > 64 * 1024 * 1024) return done(new Error('bad MP4 box'));
          if (pending.length < size) break;
          const type = pending.toString('ascii', 4, 8);
          group.push(pending.subarray(0, size));
          pending = pending.subarray(size);
          // Flush after moov (init segment) and after each mdat (one media fragment).
          if (type === 'moov' || type === 'mdat') {
            this.push(retimer.process(Buffer.concat(group)));
            group = [];
          }
        }
        done();
      } catch (e) { done(e); }
    },
  });
}

export class Fmp4Retimer {
  constructor({ timescale = 1000, now = () => Date.now() } = {}) {
    this.timescale = timescale;
    this.now = now;
    this.start = null;
    this.lastAt = null;
    this.nextTime = 0;
    this.lastDur = 250;
  }

  /** Returns a (possibly modified) copy of one WebSocket binary message. */
  process(data) {
    const buf = Buffer.from(data); // copy; we patch in place
    let isMedia = false;
    eachBox(buf, 0, buf.length, (t) => { if (t === 'moof') isMedia = true; });
    if (!isMedia) {
      eachBox(buf, 0, buf.length, (t, a) => {
        if (t === 'mdhd') {
          const v = buf[a + 8];
          buf.writeUInt32BE(this.timescale, a + (v === 1 ? 28 : 20));
        }
      });
      return buf;
    }

    const now = this.now();
    if (this.start === null) this.start = now;
    // Duration of this fragment = gap since the previous one (clamped to 20 ms..2 s).
    const gap = this.lastAt === null ? this.lastDur : Math.min(2000, Math.max(20, now - this.lastAt));
    this.lastAt = now;
    this.lastDur = gap;

    let samples = 0, tfhdDurOffset = null, trun = null;
    eachBox(buf, 0, buf.length, (t, a) => {
      if (t === 'tfhd') {
        const flags = buf.readUInt32BE(a + 8) & 0xffffff;
        let o = a + 16; // after version/flags + track_ID
        if (flags & 0x1) o += 8;
        if (flags & 0x2) o += 4;
        if (flags & 0x8) tfhdDurOffset = o;
      } else if (t === 'trun') {
        const flags = buf.readUInt32BE(a + 8) & 0xffffff;
        samples = buf.readUInt32BE(a + 12);
        trun = { a, flags };
      } else if (t === 'tfdt') {
        const v = buf[a + 8];
        const ms = Math.round(this.nextTime);
        if (v === 1) buf.writeBigUInt64BE(BigInt(ms), a + 12);
        else buf.writeUInt32BE(ms >>> 0, a + 12);
      }
    });
    const per = Math.max(1, Math.round(gap / Math.max(1, samples)));
    if (tfhdDurOffset !== null) buf.writeUInt32BE(per, tfhdDurOffset);
    if (trun && trun.flags & 0x100) {
      let o = trun.a + 16;
      if (trun.flags & 0x1) o += 4;
      if (trun.flags & 0x4) o += 4;
      for (let i = 0; i < samples; i++) {
        buf.writeUInt32BE(per, o);
        o += 4;
        if (trun.flags & 0x200) o += 4;
        if (trun.flags & 0x400) o += 4;
        if (trun.flags & 0x800) o += 4;
      }
    }
    this.nextTime += per * Math.max(1, samples);
    return buf;
  }
}
