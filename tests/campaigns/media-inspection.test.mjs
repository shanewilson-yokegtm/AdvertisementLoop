import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { load } from './load.mjs';

const { inspectCreativeMedia } = load('src/lib/server/media-inspection.ts');
const fixture = name => readFile(new URL(`./media-fixtures/${name}`, import.meta.url));

test('real PNG and H.264 MP4 bytes reveal each production rendition size and video duration', async () => {
  for (const [name, height] of [['square', 1080], ['feed45', 1350], ['vertical', 1920]]) {
    assert.deepEqual(await inspectCreativeMedia(await fixture(`${name}.png`), 'image/png'), {
      width: 1080, height, contentType: 'image/png', durationSec: null,
    });
    assert.deepEqual(await inspectCreativeMedia(await fixture(`${name}.mp4`), 'video/mp4'), {
      width: 1080, height, contentType: 'video/mp4', durationSec: 1,
    });
  }
});

test('JPEG is fully decoded and rotated EXIF geometry is refused', async () => {
  const source = await fixture('feed45.png');
  const jpeg = await sharp(source).jpeg().toBuffer();
  assert.deepEqual(await inspectCreativeMedia(jpeg, 'image/jpeg'), {
    width: 1080, height: 1350, contentType: 'image/jpeg', durationSec: null,
  });
  const rotated = await sharp(source).withMetadata({ orientation: 6 }).jpeg().toBuffer();
  await assert.rejects(inspectCreativeMedia(rotated, 'image/jpeg'), /complete, decodable/);
  await assert.rejects(inspectCreativeMedia(jpeg.subarray(0, jpeg.length - 10), 'image/jpeg'), /complete, decodable/);
});

test('fake bytes, header-only images and MIME declarations that contradict actual encoding fail closed', async () => {
  const png = await fixture('feed45.png');
  const mp4 = await fixture('feed45.mp4');
  const jpeg = await sharp(png).jpeg().toBuffer();
  for (const [bytes, mime] of [
    [Buffer.alloc(0), 'image/png'], [Buffer.from('fixture image bytes'), 'image/png'],
    [png.subarray(0, 33), 'image/png'], [png.subarray(0, Math.floor(png.length / 2)), 'image/png'],
    [png, 'image/jpeg'], [jpeg, 'image/png'], [mp4, 'image/png'], [png, 'video/mp4'],
    [png, 'image/webp'], [mp4, 'video/quicktime'],
  ]) await assert.rejects(inspectCreativeMedia(bytes, mime));
});

test('animated PNG cannot pass as a single static creative even when its first frame decodes', async () => {
  const animated = await fixture('animated.png');
  assert.equal((await sharp(animated).metadata()).format, 'png');
  await assert.rejects(inspectCreativeMedia(animated, 'image/png'), /complete, decodable/);
});

test('unsupported video codec, rotation and anamorphic pixels cannot masquerade as a native rendition', async () => {
  for (const name of ['unsupported-codec', 'rotated', 'anamorphic'])
    await assert.rejects(inspectCreativeMedia(await fixture(`${name}.mp4`), 'video/mp4'), /H\.264.*square pixels/);
});

test('videos outside the supported 1–15 second production envelope are refused', async () => {
  for (const name of ['too-short', 'too-long'])
    await assert.rejects(inspectCreativeMedia(await fixture(`${name}.mp4`), 'video/mp4'), /1–15 seconds/);
});

test('MP4 headers and truncated media cannot satisfy playback inspection', async () => {
  const mp4 = await fixture('vertical.mp4');
  const headerOnly = mp4.subarray(0, 32);
  const truncated = mp4.subarray(0, Math.floor(mp4.length * 0.7));
  await assert.rejects(inspectCreativeMedia(headerOnly, 'video/mp4'));
  await assert.rejects(inspectCreativeMedia(truncated, 'video/mp4'));
});

test('an unavailable video decoder blocks motion and always removes temporary media', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'yoke-media-inspection-test-'));
  const previousPath = process.env.FFPROBE_PATH;
  const previousTemp = process.env.TMPDIR;
  try {
    process.env.FFPROBE_PATH = join(directory, 'missing-ffprobe');
    process.env.TMPDIR = directory;
    await assert.rejects(inspectCreativeMedia(await fixture('feed45.mp4'), 'video/mp4'), /Install ffprobe or configure FFPROBE_PATH/);
    assert.deepEqual(await readdir(directory), []);
  } finally {
    if (previousPath === undefined) delete process.env.FFPROBE_PATH; else process.env.FFPROBE_PATH = previousPath;
    if (previousTemp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previousTemp;
    await rm(directory, { recursive: true, force: true });
  }
});
