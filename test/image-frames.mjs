import { VideoSource } from '../src/video.js';
const img = process.env.MOSS_VIDEO_IMAGE || process.argv[2];
if (!img) { console.error('usage: node test/image-frames.mjs <png>'); process.exit(1); }
const got = [];
const vs = new VideoSource({ source: 'image', imagePath: img }, (f) => {
  got.push({ bytes: f.payload.length, key: !!f.key });
  if (got.length <= 6) console.log('frame', got.length, f.payload.length, 'key=' + !!f.key, 'b0=0x' + f.payload[0].toString(16));
});
vs.start({ codec: 'vp8', fps: 5, bitrate_kbps: 200, max_long_side: 640, keyframe_interval_ms: 2000 });
setTimeout(() => {
  vs.stop();
  const keys = got.filter((x) => x.key).length;
  console.log('TOTAL', got.length, 'keyframes', keys, 'bytes', got.reduce((a, x) => a + x.bytes, 0));
  process.exit(got.length && keys ? 0 : 2);
}, 3500);
