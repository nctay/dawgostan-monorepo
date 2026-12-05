import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { convertAnimatedWebpToMp4, fitTelegramPhotoDimensions } from "./index.js";

describe("Telegram photo dimensions", () => {
  it("fits oversized and extreme images within Telegram limits", () => {
    const oversized = fitTelegramPhotoDimensions(8_037, 7_000);
    expect(oversized.canvasWidth + oversized.canvasHeight).toBeLessThanOrEqual(10_000);
    expect(oversized.contentWidth).toBe(oversized.canvasWidth);
    expect(oversized.contentHeight).toBe(oversized.canvasHeight);

    const extreme = fitTelegramPhotoDimensions(10_000, 100);
    expect(extreme.canvasWidth + extreme.canvasHeight).toBeLessThanOrEqual(10_000);
    expect(extreme.canvasWidth / extreme.canvasHeight).toBeLessThanOrEqual(20);
    expect(extreme.contentHeight).toBeLessThan(extreme.canvasHeight);
  });
});

describe("WebP conversion output validation", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([false, true])("rejects a successful delegate with invalid output (file exists: %s)", async (createOutput) => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "webp-output-test-"));
    const outputPath = path.join(directory, "animation.mp4");
    try {
      await fs.writeFile(path.join(directory, "magick"), `#!/usr/bin/env node
${createOutput ? 'require("node:fs").writeFileSync(process.argv.at(-1), "partial MP4");' : ""}
`, { mode: 0o755 });
      vi.stubEnv("PATH", `${directory}${path.delimiter}${process.env.PATH ?? ""}`);

      await expect(convertAnimatedWebpToMp4("input.webp", outputPath, { timeoutMs: 10_000 })).rejects.toThrow(/ffprobe/);
      await expect(fs.stat(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
