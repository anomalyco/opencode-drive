import { mkdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import type { Terminal } from "../client/protocol.js";

export async function renderScreenshot(
  frame: Terminal.CapturedFrame,
  directory: string,
  name?: string,
  keys?: ReadonlyArray<string>,
) {
  const { renderFrame } = await import("../recording/render.js");
  return writeScreenshot(renderFrame(frame, { keys }), directory, name);
}

/** Writes an encoded PNG as the named screenshot and returns its absolute path. */
export async function writeScreenshot(
  png: Uint8Array,
  directory: string,
  name?: string,
) {
  const filename = name ?? `screenshot-${crypto.randomUUID()}`;
  if (
    !filename ||
    filename.includes("/") ||
    filename.includes("\\") ||
    extname(filename)
  )
    throw new Error("screenshot name must not contain a path or extension");
  const output = resolve(directory);
  await mkdir(output, { recursive: true });
  const path = join(output, `${filename}.png`);
  await Bun.write(path, png);
  return path;
}
