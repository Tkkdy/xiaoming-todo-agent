const { execFileSync } = require("node:child_process");
const { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } = require("node:fs");
const { join, resolve } = require("node:path");
const { createInterface } = require("node:readline/promises");

async function launch() {
  process.chdir(__dirname);
  const dir = resolve(
    process.env.XIAOMING_DATA_DIR || join(process.env.LOCALAPPDATA, "XiaomingTodo"),
  );
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "model.json");
  const shell = join(
    process.env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const args = ["-NoLogo", "-NoProfile", "-Command"];
  if (process.argv.includes("--configure")) {
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const mode = (await prompt.question("1. DeepSeek    2. 本机兼容模型\n请选择模型：")).trim();
    let config;
    if (mode === "2") {
      const port = Number(await prompt.question("本机模型端口（模型名 xiaoming-local）："));
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("无效端口");
      config = { port };
    }
    prompt.close();
    if (mode === "1") {
      console.log("请输入 DeepSeek API Key（输入时隐藏）：");
      execFileSync(
        shell,
        [
          ...args,
          "$ErrorActionPreference='Stop'; $s=Read-Host -AsSecureString; if (!$s.Length) {exit 1}; [IO.File]::WriteAllText($env:XIAOMING_CONFIG_TEMP, (@{encrypted=(ConvertFrom-SecureString $s)} | ConvertTo-Json -Compress))",
        ],
        { stdio: "inherit", env: { ...process.env, XIAOMING_CONFIG_TEMP: file + ".new" } },
      );
      config = JSON.parse(readFileSync(file + ".new", "utf8"));
    }
    if (!config) throw Error("请选择 1 或 2");
    writeFileSync(file + ".new", JSON.stringify(config));
    renameSync(file + ".new", file);
    console.log("配置已保存。请关闭原服务窗口，再双击 Start.cmd。");
    return;
  }
  if (existsSync(file)) {
    const config = JSON.parse(readFileSync(file, "utf8"));
    if (config.port) process.env.TODO_LOCAL_MODEL_PORT = String(config.port);
    else if (config.encrypted) {
      delete process.env.TODO_LOCAL_MODEL_PORT;
      process.env.DEEPSEEK_API_KEY = execFileSync(
        shell,
        [
          ...args,
          "$ErrorActionPreference='Stop'; $s=ConvertTo-SecureString ([Console]::In.ReadToEnd()); [Console]::Write(([System.Net.NetworkCredential]::new('', $s)).Password)",
        ],
        { encoding: "utf8", input: config.encrypted, windowsHide: true },
      ).trim();
    }
  }
  process.env.PORT ||= "32741";
  process.argv.push("--desktop");
  require("./app.cjs");
}
launch().catch(() => {
  console.error("无法启动或保存配置。请检查数据目录和当前 Windows 用户的模型配置。");
  process.exitCode = 1;
});
