import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

// Load package-local .env.test first for integration/E2E credentials, then repo-root .env fallback.
const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
dotenv.config({ path: path.resolve(serverRoot, ".env.test"), override: true });
dotenv.config({ path: path.resolve(serverRoot, "../.env") });

process.env.PASEO_SUPERVISED = "0";
process.env.GIT_TERMINAL_PROMPT = "0";
process.env.GIT_SSH_COMMAND = "ssh -oBatchMode=yes";
process.env.SSH_ASKPASS = "/usr/bin/false";
process.env.SSH_ASKPASS_REQUIRE = "force";
process.env.DISPLAY = process.env.DISPLAY ?? "1";

// yuyi 测试全局隔离（G31b）：任何在自身文件里未设 YUYI_STATE_DIR 的测试，
// 写 core 任务记录时落在临时目录而非真实 ~/.yuyi/tasks——
// 此前 projection-rebuild 等 fixture（task-attach-loop 等 9 件）曾写入真实状态被 v3 侧栏当成真票。
process.env.YUYI_STATE_DIR =
  process.env.YUYI_STATE_DIR ?? path.join(os.tmpdir(), "yuyi-test-state");
