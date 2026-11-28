import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, join, dirname, basename } from "node:path";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  existsSync,
  rmSync,
} from "node:fs";
if (process.platform !== "win32" || process.arch !== "x64")
  throw Error("请在 Windows x64 上打包。");
const stage = mkdtempSync(join(tmpdir(), "xiaoming-dist-"));
const root = join(stage, "Xiaoming");
const zip = resolve("dist", "Xiaoming-Final-Windows-x64.zip");
try {
  for (const sub of ["public", "dist", "runtime", "licenses"])
    mkdirSync(join(root, sub), { recursive: true });
  const server = await build({
    entryPoints: ["server/index.ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    metafile: true,
    outfile: join(root, "app.cjs"),
  });
  const browser = await build({
    entryPoints: ["src/main.tsx"],
    bundle: true,
    minify: true,
    metafile: true,
    outfile: join(root, "dist/chat.js"),
  });
  for (const f of ["logo.png", "index.html", "style.css"])
    copyFileSync(join("public", f), join(root, "public", f));
  copyFileSync(process.execPath, join(root, "runtime/node.exe"));
  copyFileSync("windows-launch.cjs", join(root, "windows-launch.cjs"));
  copyFileSync("WINDOWS.md", join(root, "Readme.txt"));
  for (const [name, flags] of [
    ["Start", ""],
    ["Configure", " --configure"],
  ]) {
    writeFileSync(
      join(root, name + ".cmd"),
      [
        "@echo off",
        'cd /d "%~dp0"',
        "runtime\\node.exe windows-launch.cjs" + flags,
        "if errorlevel 1 (pause & exit /b 1)",
        ...(flags ? ["pause"] : []),
        "",
      ].join("\r\n"),
    );
  }
  const seen = new Set();
  for (const input of [
    ...Object.keys(server.metafile.inputs),
    ...Object.keys(browser.metafile.inputs),
  ]) {
    if (!input.startsWith("node_modules/")) continue;
    let dir = dirname(resolve(input));
    while (dir !== dirname(dir)) {
      if (existsSync(join(dir, "package.json"))) {
        const pkg = JSON.parse(readFileSync(join(dir, "package.json")));
        if (pkg.name && pkg.version && !seen.has(dir)) {
          seen.add(dir);
          const license = readdirSync(dir).find((f) => /^licen[cs]e(\.|$)/i.test(f));
          if (license)
            copyFileSync(
              join(dir, license),
              join(root, "licenses", pkg.name.replaceAll("/", "-") + "-" + pkg.version + ".txt"),
            );
        }
      }
      if (basename(dirname(dir)) === "node_modules") break;
      dir = dirname(dir);
    }
  }
  const notice = process.env.XIAOMING_NODE_LICENSE;
  if (notice) copyFileSync(notice, join(root, "licenses/node.txt"));
  else {
    const response = await fetch(
      "https://raw.githubusercontent.com/nodejs/node/" + process.version + "/LICENSE",
    );
    if (!response.ok) throw Error("无法获取对应 Node 许可证，请设置 XIAOMING_NODE_LICENSE。");
    writeFileSync(join(root, "licenses/node.txt"), await response.text());
  }
  mkdirSync(dirname(zip), { recursive: true });
  execFileSync("tar.exe", ["-a", "-cf", zip, "-C", stage, "Xiaoming"]);
  console.log(zip);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
