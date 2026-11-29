// 在 CI 的 Pages 构建环境（bash、tools/requirements.txt）中按正式发布步骤验收。
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("Pages 工作流实际生成的家长页模块及三个 AI 模块均可解析、加载", async (t) => {
  const stage = mkdtempSync(join(tmpdir(), "curio-pages-"));
  t.after(() => rmSync(stage, { recursive: true, force: true }));

  // find app 按真实目录枚举；其余输入只读，直接复用工作树。
  cpSync(join(root, "app"), join(stage, "app"), { recursive: true });
  for (const dir of ["content", "engine", "kernel", "tools"]) {
    symlinkSync(join(root, dir), join(stage, dir), "dir");
  }

  // 取工作流真正组装正式外壳的步骤，发布规则改了这个测试也跟着改。
  const workflow = readFileSync(join(root, ".github/workflows/pages.yml"));
  const script = execFileSync("python", ["-c", [
    "import sys, yaml",
    "steps = yaml.safe_load(sys.stdin)['jobs']['build']['steps']",
    "print(next(step['run'] for step in steps if 'tools/build_release.py' in step.get('run', '')))",
  ].join("\n")], { input: workflow, encoding: "utf8" });
  execFileSync("bash", ["-e", "-o", "pipefail", "-c", script], { cwd: stage });

  for (const name of ["parent", "ai-client", "ai-navigator", "ai-settings"]) {
    await import(pathToFileURL(join(stage, "_site", "app", name + ".js")).href);
  }
});
