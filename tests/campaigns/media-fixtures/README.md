# Actual media fixtures

These are deterministic synthetic files for decoder and publication tests. They are not campaign artwork.

`square`, `feed45` and `vertical` contain fully encoded PNGs and H.264 MP4s at 1080×1080, 1080×1350 and 1080×1920. MP4s use yuv420p, square pixels, ten frames at 10 fps (1 second), no audio and faststart. Images were generated using sharp 0.35.5; videos were generated with FFmpeg `color=c=0x31567c`, `libx264`, `-pix_fmt yuv420p` and `-movflags +faststart`.

Negative MP4 fixtures contain real unsupported MPEG-4 Part 2 video (`unsupported-codec`), 90-degree display rotation (`rotated`, copied from feed45), H.264 with a 2:1 sample aspect ratio (`anamorphic`), and unsupported lengths of 0.4 and 16 seconds (`too-short`, `too-long`). Corruption tests truncate actual fixture bytes rather than substituting fake decoder responses.

`animated.png` is a two-frame APNG generated with FFmpeg's `testsrc2` and APNG encoder. Its first frame decodes through sharp, so it verifies that static approval explicitly refuses animation rather than trusting image metadata alone.

Video tests and server motion inspection require ffprobe on PATH or the configured `FFPROBE_PATH`. The server fails closed if that binary is unavailable. FFmpeg is not required to run tests: all MP4 files are checked in.
