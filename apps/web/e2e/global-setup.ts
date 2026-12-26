import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
// @ts-expect-error plain ESM helpers without type declarations
import { startPlatform } from "../../../tools/dev.mjs";
// @ts-expect-error plain ESM helpers without type declarations
import { startMockLlm } from "../../../tools/mock-llm.mjs";
import { setHandles } from "./handles";

export const TEST_KEY = "sk-test-0000000000000000";

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

/** Same shape as tools/smoke-local.mjs settingsSmoke: non-fake mode, temp state, random ports, mock model server. */
export default async function globalSetup(): Promise<void> {
  if (!process.env.MYE_E2E) return;
  const webRoot = path.resolve(import.meta.dirname, "..");
  if (!fs.existsSync(path.join(webRoot, "dist", "index.html"))) {
    throw new Error("apps/web/dist is missing: run `pnpm --filter @mye/web build` first");
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mye-e2e-"));
  const mock = await startMockLlm({ apiKey: TEST_KEY });
  const ports = { node: await freePort(), agents: await freePort() };
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(ANTHROPIC_|OPENAI_|MYE_LLM_)/.test(k) && k !== "MYE_FAKE_LLM",
    ),
  );
  let platform: { nodeUrl: string; stop: () => Promise<void> };
  try {
    platform = await startPlatform({
      watch: false,
      quiet: true,
      ports,
      dbPath: path.join(tmp, "mye.db"),
      baseEnv: env,
      env: {
        MYE_AGENTS_DB_PATH: path.join(tmp, "agents.db"),
        // without this the builder profile persists in .mye-local/ and leaks between runs
        MYE_PROFILE_DB_PATH: path.join(tmp, "profile.db"),
        MYE_VAULT_BACKEND: "file",
        MYE_MASTER_KEY_PATH: path.join(tmp, "master.key"),
        MYE_WEB_DIST: path.join(webRoot, "dist"),
        MYE_FAKE_SEARCH: "1",
      },
      onUnexpectedExit: (name: string, c: number) => console.error(`e2e: ${name} exited unexpectedly (${c})`),
    });
  } catch (e) {
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  process.env.MYE_E2E_BASE_URL = platform.nodeUrl;
  process.env.MYE_E2E_MOCK_URL = mock.url;
  setHandles({ platform, mock, tmp });
}
