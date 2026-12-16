import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const LAUNCHD_LABEL = "local.llm-relay";

export function getLaunchAgentPlistPath(label = LAUNCHD_LABEL) {
  return path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

export function renderLaunchAgentPlist({
  label = LAUNCHD_LABEL,
  nodePath = process.execPath,
  daemonScriptPath,
  configPath,
  logDir = path.join(os.homedir(), ".local", "state", "llm-relay")
}) {
  if (!daemonScriptPath) {
    throw new Error("daemonScriptPath is required");
  }
  const stdoutLog = path.join(logDir, "daemon.out.log");
  const stderrLog = path.join(logDir, "daemon.err.log");
  const args = [nodePath, daemonScriptPath];
  if (configPath) {
    args.push("--config", configPath);
  }

  const argTags = args.map((a) => `    <string>${escapeXml(a)}</string>`).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argTags}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrLog)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
</dict>
</plist>
`;
}

export function installLaunchAgent({
  label = LAUNCHD_LABEL,
  nodePath = process.execPath,
  daemonScriptPath,
  configPath,
  logDir = path.join(os.homedir(), ".local", "state", "llm-relay")
}) {
  const plistPath = getLaunchAgentPlistPath(label);
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });

  const plist = renderLaunchAgentPlist({
    label,
    nodePath,
    daemonScriptPath,
    configPath,
    logDir
  });
  fs.writeFileSync(plistPath, plist, { mode: 0o644 });

  const uid = process.getuid();
  const domain = `gui/${uid}`;
  const serviceTarget = `${domain}/${label}`;

  try {
    execFileSync("/bin/launchctl", ["bootout", serviceTarget], { stdio: "ignore" });
  } catch {
    // Ignore when not currently loaded.
  }

  execFileSync("/bin/launchctl", ["bootstrap", domain, plistPath], { stdio: "inherit" });
  execFileSync("/bin/launchctl", ["kickstart", "-k", serviceTarget], { stdio: "inherit" });

  return { plistPath, label, serviceTarget, logDir };
}

export function uninstallLaunchAgent(label = LAUNCHD_LABEL) {
  const plistPath = getLaunchAgentPlistPath(label);
  const uid = process.getuid();
  const serviceTarget = `gui/${uid}/${label}`;

  try {
    execFileSync("/bin/launchctl", ["bootout", serviceTarget], { stdio: "ignore" });
  } catch {
    // Ignore if already unloaded.
  }

  if (fs.existsSync(plistPath)) {
    fs.unlinkSync(plistPath);
  }

  return { plistPath, label, serviceTarget };
}
