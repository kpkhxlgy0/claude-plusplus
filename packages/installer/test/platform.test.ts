import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { discoverClaudeInstall, parseClaudeAppxPackageJson } from "../src/platform.ts";

const installLocation = "C:\\Program Files\\WindowsApps\\Claude_1.26832.0.0_x64__pzs8sxrjxfjjc";

test("parses a Claude Appx record into verified executable and ASAR paths", () => {
  const install = parseClaudeAppxPackageJson(
    JSON.stringify({
      Name: "Claude",
      Version: "1.26832.0.0",
      InstallLocation: installLocation,
      PackageFullName: "Claude_1.26832.0.0_x64__pzs8sxrjxfjjc",
    }),
    () => true,
  );

  assert.deepEqual(install, {
    packageFullName: "Claude_1.26832.0.0_x64__pzs8sxrjxfjjc",
    packageVersion: "1.26832.0.0",
    installLocation,
    appRoot: `${installLocation}\\app`,
    executablePath: `${installLocation}\\app\\claude.exe`,
    resourcesPath: `${installLocation}\\app\\resources`,
    asarPath: `${installLocation}\\app\\resources\\app.asar`,
  });
});

test("rejects Appx metadata when the executable or ASAR is missing", () => {
  const raw = JSON.stringify({
    Name: "Claude",
    Version: "1.26832.0.0",
    InstallLocation: installLocation,
    PackageFullName: "Claude_1.26832.0.0_x64__pzs8sxrjxfjjc",
  });

  assert.throws(
    () => parseClaudeAppxPackageJson(raw, (path) => !path.endsWith("app.asar")),
    /app\.asar.*missing/i,
  );
});

test("discovers Claude through the exact Get-AppxPackage query", async () => {
  const raw = JSON.stringify({
    Name: "Claude",
    Version: "1.26832.0.0",
    InstallLocation: installLocation,
    PackageFullName: "Claude_1.26832.0.0_x64__pzs8sxrjxfjjc",
  });
  let receivedScript = "";

  const install = await discoverClaudeInstall({
    runPowerShell: async (script) => {
      receivedScript = script;
      return raw;
    },
    pathExists: () => true,
  });

  assert.equal(install.packageVersion, "1.26832.0.0");
  assert.match(receivedScript, /Get-AppxPackage/);
  assert.match(receivedScript, /Select-Object -First 1/);
});

test("discovers the newer official Store package among website and unrelated packages", {
  skip: process.platform !== "win32",
}, async () => {
  const location = "C:\\Program Files\\WindowsApps\\AnthropicPBC.Claude_18.21953.0.0_x64__fnn82j28hfe8t";
  const install = await discoverClaudeInstall({
    runPowerShell: async (script) => execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-EncodedCommand",
      Buffer.from(`
$ProgressPreference = 'SilentlyContinue'
function Get-AppxPackage {
  param([string]$Name)
  @(
  [pscustomobject]@{ Name='Claude'; Version='6.28899.6.0'; InstallLocation='C:\\old';
    PackageFullName='Claude_6.28899.6.0_x64__pzs8sxrjxfjjc' }
  [pscustomobject]@{ Name='AnthropicPBC.Claude'; Version='18.21953.0.0'; InstallLocation='${location}';
    PackageFullName='AnthropicPBC.Claude_18.21953.0.0_x64__fnn82j28hfe8t' }
  [pscustomobject]@{ Name='Unrelated.Claude'; Version='99.0.0.0'; InstallLocation='C:\\other';
    PackageFullName='Unrelated.Claude_99.0.0.0_x64__other' }
  ) | Where-Object { !$Name -or $_.Name -like $Name }
}
${script}
`, "utf16le").toString("base64"),
    ], { encoding: "utf8", windowsHide: true, timeout: 15_000 }),
    pathExists: () => true,
  });
  assert.equal(install.packageFullName, "AnthropicPBC.Claude_18.21953.0.0_x64__fnn82j28hfe8t");
  assert.equal(install.appRoot, `${location}\\app`);
});
