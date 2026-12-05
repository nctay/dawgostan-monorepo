import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { convertAnimatedWebpToMp4 } from "./index.js";

const execFileAsync = promisify(execFile);
const hasImageMagick = spawnSync("magick", ["-version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasImageMagick)("animated WebP conversion", () => {
  let directory: string;

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "webp-conversion-test-"));
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it.each([[64, 48], [64, 49], [65, 48], [65, 49]])("creates a playable MP4 from %ix%i frames", async (width, height) => {
    const inputPath = path.join(directory, "animation.webp");
    const outputPath = path.join(directory, "animation.mp4");
    await execFileAsync("magick", [
      "-size", `${width}x${height}`, "-delay", "22", "xc:red", "xc:blue", "-loop", "0", "-define", "webp:lossless=true", inputPath,
    ]);

    await convertAnimatedWebpToMp4(inputPath, outputPath, { timeoutMs: 10_000 });

    expect((await fs.stat(outputPath)).size).toBeGreaterThan(0);
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-show_entries", "stream=codec_name,pix_fmt,width,height,nb_frames", "-of", "json", outputPath,
    ]);
    const { streams } = JSON.parse(stdout);
    expect(streams).toEqual([expect.objectContaining({
      codec_name: "h264", pix_fmt: "yuv420p", width: Math.ceil(width / 2) * 2, height: Math.ceil(height / 2) * 2,
    })]);
    expect(Number(streams[0].nb_frames)).toBeGreaterThan(1);
    expect((await fs.readdir(directory)).sort()).toEqual(["animation.mp4", "animation.webp"]);
  });
});
