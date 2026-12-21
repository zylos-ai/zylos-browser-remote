import path from "node:path";
import { dataDir } from "./config.js";

export function mediaDir() {
  return path.resolve(dataDir(), "media");
}

export function attachmentPath(item) {
  if (item?.imageReadRequired !== true && item?.fileReadRequired !== true) return;
  if (typeof item.path !== "string" || !/^media\/(?:attachment|download)-[\w.-]+$/.test(item.path)) return;
  return path.resolve(dataDir(), item.path);
}
