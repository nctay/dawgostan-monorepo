import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePhotoForTelegram } from "./index.js";

const execFileAsync = promisify(execFile);
// A synthetic 64x64 red AVIF, kept inline so the tests need only a decoder.
const avif = Buffer.from(
  "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAjAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAABAAAAAQAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAArbWRhdAoKAAAAAq//iV8gCDIVEACsAgUUIIEAAAMlA6Iofx4PJCp0",
  "base64",
);
const hasAvifDecoder = spawnSync("magick", ["identify", "avif:-"], { input: avif, timeout: 10_000 }).status === 0;

describe.skipIf(!hasAvifDecoder)("AVIF photos for Telegram", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "avif-conversion-test-"));
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it.each(["image/avif", "application/octet-stream", undefined])("converts an extensionless AVIF to PNG with MIME %s", async mimeType => {
    const inputPath = path.join(directory, "archive-media-fixture");
    await fs.writeFile(inputPath, avif);
    let outputPath: string | undefined;
    try {
      const result = await normalizePhotoForTelegram(inputPath, mimeType, { timeoutMs: 10_000 });
      outputPath = result.filePath;
      expect(result.mimeType).toBe("image/png");
      expect(result.filePath).not.toBe(inputPath);
      const { stdout } = await execFileAsync("magick", ["identify", "-format", "%m %w %h", result.filePath]);
      expect(stdout).toBe("PNG 64 64");
      expect(await fs.readFile(inputPath)).toEqual(avif);
    } finally {
      if (outputPath && outputPath !== inputPath) await fs.rm(outputPath, { force: true });
    }
  });

  it.each(["png", "jpeg"])("keeps a small %s photo unchanged", async format => {
    const inputPath = path.join(directory, `photo.${format}`);
    await execFileAsync("magick", ["-size", "64x64", "xc:red", inputPath]);
    const mimeType = `image/${format}`;

    await expect(normalizePhotoForTelegram(inputPath, mimeType, { timeoutMs: 10_000 })).resolves.toEqual({ filePath: inputPath, mimeType });
  });

  it.each(["image/avif", "application/octet-stream"])("keeps all animated AVIF frames with MIME %s", async mimeType => {
    // ffmpeg testsrc2, 64x48 at 4 fps for one second; includes a separate still-image stream.
    const inputPath = path.join(directory, "archive-media-animation");
    await fs.copyFile(new URL("./fixtures/animated.avif", import.meta.url), inputPath);
    let outputPath: string | undefined;
    try {
      const result = await normalizePhotoForTelegram(inputPath, mimeType, { timeoutMs: 10_000 });
      outputPath = result.filePath;
      const { stdout } = await execFileAsync("ffprobe", [
        "-v", "error", "-show_entries", "stream=codec_name,pix_fmt,width,height,nb_frames,duration", "-of", "json", result.filePath,
      ]);
      expect(JSON.parse(stdout).streams).toEqual([expect.objectContaining({
        codec_name: "h264", pix_fmt: "yuv420p", width: 64, height: 48, nb_frames: "4", duration: "1.000000",
      })]);
      expect(result).toMatchObject({ mimeType: "video/mp4", telegramSendAsAnimation: true });
      expect(await fs.readdir(directory)).toEqual([path.basename(inputPath)]);
    } finally {
      if (outputPath && outputPath !== inputPath) await fs.rm(outputPath, { force: true });
    }
  });
});
