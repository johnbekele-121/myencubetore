import fs from "node:fs";
import { getHandles } from "./handles";

export default async function globalTeardown(): Promise<void> {
  const h = getHandles();
  if (!h) return;
  try {
    await h.platform.stop();
  } finally {
    try {
      await h.mock.close();
    } finally {
      fs.rmSync(h.tmp, { recursive: true, force: true });
    }
  }
}
