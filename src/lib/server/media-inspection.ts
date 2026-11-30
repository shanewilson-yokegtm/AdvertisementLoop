import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

export type InspectedCreativeMedia = {
  width: number; height: number; contentType: string; durationSec: number | null;
};

const runFile = promisify(execFile);
const MAX_PIXELS = 40_000_000;
const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const dimensionsValid = (width: unknown, height: unknown) =>
  positiveInteger(width) && positiveInteger(height) && width * height <= MAX_PIXELS;

function assertStaticPng(bytes: Buffer) {
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    throw new Error('Not a PNG.');
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset + size + 12 > bytes.length || type === 'acTL') throw new Error('Incomplete or animated PNG.');
    offset += size + 12;
    if (type === 'IEND') {
      if (size !== 0 || offset !== bytes.length) throw new Error('Invalid PNG ending.');
      return;
    }
  }
  throw new Error('Incomplete PNG.');
}

/** Inspect the uploaded bytes, never their filename or caller-supplied dimensions.
 * PNG/JPEG are fully decoded by sharp. MP4 uses the pinned platform ffprobe
 * package (or the explicit FFPROBE_PATH override); a missing decoder blocks publication.
 * This checks media integrity and geometry, not composition or visual approval. */
export async function inspectCreativeMedia(bytes: Buffer, declaredContentType: string): Promise<InspectedCreativeMedia> {
  if (!Buffer.isBuffer(bytes) || !bytes.length) throw new Error('The creative media file is empty.');
  if (declaredContentType === 'image/png' || declaredContentType === 'image/jpeg') {
    if (bytes.length > 30 * 1024 * 1024) throw new Error('The image exceeds the supported 30 MB limit.');
    try {
      // libvips reads only the first APNG frame and does not report pages for it.
      // Refuse its animation-control chunk rather than treating it as a still.
      if (declaredContentType === 'image/png') assertStaticPng(bytes);
      // Dynamic import also works in the small CommonJS test loader used by the
      // campaign suites. sharp is a native server dependency, never browser code.
      const imported = await import('sharp');
      const sharp = (imported.default || imported) as typeof imported.default;
      const image = sharp(bytes, { failOn: 'warning', limitInputPixels: MAX_PIXELS }).timeout({ seconds: 15 });
      const metadata = await image.metadata();
      const expected = declaredContentType === 'image/png' ? 'png' : 'jpeg';
      if (metadata.format !== expected || !dimensionsValid(metadata.width, metadata.height)
        || (metadata.pages ?? 1) !== 1 || (metadata.orientation ?? 1) !== 1)
        throw new Error('Unsupported image geometry or encoding.');
      // metadata() alone accepts some header-only/truncated files. stats() reads
      // every pixel and failOn rejects decoder warnings as well as fatal errors.
      await image.stats();
      return { width: metadata.width!, height: metadata.height!, contentType: declaredContentType, durationSec: null };
    } catch {
      throw new Error('The image must be a complete, decodable PNG or JPEG with matching encoding and unrotated dimensions.');
    }
  }
  if (declaredContentType !== 'video/mp4') throw new Error('Creative media must use PNG, JPEG or H.264 MP4 encoding.');
  if (bytes.length > 200 * 1024 * 1024) throw new Error('The video exceeds the supported 200 MB limit.');
  // The MOV demuxer also accepts QuickTime, HEIC and other containers. Require an
  // MP4 file type box rather than allowing those files under an MP4 declaration.
  const brands = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'iso7', 'iso8', 'iso9', 'avc1', 'mp41', 'mp42', 'dash', 'M4V ', 'MSNV']);
  if (bytes.length < 16 || bytes.toString('ascii', 4, 8) !== 'ftyp' || !brands.has(bytes.toString('ascii', 8, 12)))
    throw new Error('The video bytes do not identify a supported MP4 container.');

  const directory = await mkdtemp(join(tmpdir(), 'yoke-creative-media-'));
  try {
    const path = join(directory, 'creative.mp4');
    await writeFile(path, bytes, { mode: 0o600 });
    let stdout: string; let stderr: string;
    try {
      const installed = process.env.FFPROBE_PATH ? null : await import('@ffprobe-installer/ffprobe');
      const ffprobePath = process.env.FFPROBE_PATH || (installed!.default || installed!).path;
      const result = await runFile(ffprobePath, [
        '-v', 'error', '-threads', '1', '-max_pixels', String(MAX_PIXELS), '-protocol_whitelist', 'file',
        '-enable_drefs', '0', '-use_absolute_path', '0', '-err_detect', 'explode',
        '-count_frames', '-show_streams', '-show_format',
        '-of', 'json', path,
      ], { timeout: 30_000, maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true });
      stdout = result.stdout; stderr = result.stderr;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'EACCES')
        throw new Error('Video inspection is unavailable. Install ffprobe or configure FFPROBE_PATH before publishing motion assets.');
      throw new Error('The video could not be fully decoded within the supported inspection limits.');
    }
    if (stderr.trim()) throw new Error('The video contains decoder errors; export a complete valid MP4.');
    let result: any;
    try { result = JSON.parse(stdout); } catch { throw new Error('The video inspection result could not be verified.'); }
    const streams = Array.isArray(result?.streams) ? result.streams : [];
    const videos = streams.filter((stream: any) => stream.codec_type === 'video');
    const video = videos[0];
    const duration = Number(video?.duration ?? result?.format?.duration);
    const frames = Number(video?.nb_read_frames);
    const rotation = [...(Array.isArray(video?.side_data_list) ? video.side_data_list : []).map((data: any) => data.rotation), video?.tags?.rotate]
      .filter(value => value !== undefined && value !== null);
    if (videos.length !== 1 || video.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p'
      || !dimensionsValid(video.width, video.height)
      || video.sample_aspect_ratio !== '1:1'
      || rotation.some(value => !Number.isFinite(Number(value)) || Number(value) !== 0)
      || !Number.isFinite(duration) || duration < 1 || duration > 15 || !Number.isSafeInteger(frames) || frames <= 0
      || (video.nb_frames !== undefined && video.nb_frames !== 'N/A' && Number(video.nb_frames) !== frames)
      || streams.some((stream: any) => stream.codec_type !== 'video' && (stream.codec_type !== 'audio' || stream.codec_name !== 'aac')))
      throw new Error('Video must contain one unrotated H.264 stream with square pixels, yuv420p color, 1–15 seconds of valid playback and optional AAC audio.');
    return { width: video.width, height: video.height, contentType: 'video/mp4', durationSec: duration };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
