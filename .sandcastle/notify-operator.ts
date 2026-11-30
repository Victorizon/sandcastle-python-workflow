/**
 * Unified Operator Notification & Attention Dispatcher (`.sandcastle/notify-operator.ts`).
 *
 * Shared by EVERY user-decision / stop / completion path across both Temporal
 * (`sliceWorkflow`, `goalWorkflow`) and legacy Factory (`escalateTicketToHuman`,
 * `finalizeFactoryReport`). Zero external dependencies:
 *   1. Persistent `.sandcastle/logs/ATTENTION_NEEDED.md`
 *   2. Native Windows Desktop Toast (works on Windows & WSL2 via powershell.exe)
 *   3. Optional Webhook (`SANDCASTLE_NOTIFY_WEBHOOK_URL` — Slack / Discord / Teams / ntfy)
 *   4. Terminal bell (`\x07`) + concise console banner
 */

import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export type NotificationLevel = "decision_needed" | "complete" | "blocked" | "paused";

export interface OperatorNotification {
  readonly level: NotificationLevel;
  readonly title: string;
  readonly summary: string;
  readonly sliceId?: string;
  readonly workflowId?: string;
  readonly briefPath?: string | null;
  readonly nextAction?: string;
  readonly logsDir?: string;
}

export interface NotificationDispatchResult {
  readonly attentionFile: string;
  readonly toastAttempted: boolean;
  readonly webhookAttempted: boolean;
}

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function isNotificationSilenced(): boolean {
  return (
    process.env["SANDCASTLE_DISABLE_NOTIFICATIONS"] === "1" ||
    process.env["NODE_TEST_CONTEXT"] !== undefined ||
    process.env["CI"] === "true"
  );
}

function buildWindowsToastScript(title: string, body: string): string {
  const xml =
    `<toast><visual><binding template="ToastGeneric">` +
    `<text>${escapeXml(title.slice(0, 120))}</text>` +
    `<text>${escapeXml(body.slice(0, 240))}</text>` +
    `</binding></visual></toast>`;
  const encodedXml = Buffer.from(xml, "utf8").toString("base64");
  return [
    "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
    "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null",
    `$xmlText = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedXml}'))`,
    "$doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "$doc.LoadXml($xmlText)",
    "$toast = New-Object Windows.UI.Notifications.ToastNotification $doc",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Sandcastle Factory').Show($toast)",
  ].join("; ");
}

function fireWindowsToast(title: string, body: string): boolean {
  if (isNotificationSilenced()) return false;
  const isWinOrWsl =
    process.platform === "win32" ||
    Boolean(process.env["WSL_DISTRO_NAME"]) ||
    Boolean(process.env["WSL_INTEROP"]);
  if (!isWinOrWsl) return false;
  try {
    const script = buildWindowsToastScript(title, body);
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
      { stdio: "ignore", detached: true },
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function fireWebhook(note: OperatorNotification): Promise<boolean> {
  const url = process.env["SANDCASTLE_NOTIFY_WEBHOOK_URL"]?.trim();
  if (!url || isNotificationSilenced()) return false;
  const lines = [
    `*[Sandcastle · ${note.level.toUpperCase()}]* ${note.title}`,
    note.summary,
    note.briefPath ? `Decision Brief: \`${note.briefPath}\`` : null,
    note.nextAction ? `Next: ${note.nextAction}` : null,
  ].filter(Boolean);
  const text = lines.join("\n");
  try {
    await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        content: text,
        title: note.title,
        level: note.level,
        summary: note.summary,
        sliceId: note.sliceId,
        workflowId: note.workflowId,
        briefPath: note.briefPath,
        nextAction: note.nextAction,
      }),
      signal: AbortSignal.timeout(5_000),
    });
    return true;
  } catch {
    return false;
  }
}

export function writeAttentionFile(note: OperatorNotification): string {
  const logsDir = note.logsDir ?? path.join(".sandcastle", "logs");
  mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, "ATTENTION_NEEDED.md");
  if (note.level === "complete") {
    try {
      rmSync(filePath, { force: true });
    } catch {
      // ignore
    }
    return filePath;
  }
  const md = [
    `# Sandcastle Attention Needed (${note.level})`,
    "",
    `- **Updated:** ${new Date().toISOString()}`,
    note.sliceId ? `- **Slice:** \`${note.sliceId}\`` : null,
    note.workflowId ? `- **Workflow:** \`${note.workflowId}\`` : null,
    note.briefPath ? `- **Decision Brief (HTML):** \`${note.briefPath}\`` : null,
    "",
    `## ${note.title}`,
    "",
    note.summary,
    "",
    note.nextAction ? `## Next Action\n\n${note.nextAction}\n` : null,
  ]
    .filter((line) => line !== null)
    .join("\n");
  writeFileSync(filePath, md, "utf8");
  return filePath;
}

export async function notifyOperator(
  note: OperatorNotification,
): Promise<NotificationDispatchResult> {
  const attentionFile = writeAttentionFile(note);
  const toastBody = note.briefPath
    ? `${note.summary} | Brief: ${path.basename(note.briefPath)}`
    : note.summary;
  const toastAttempted = fireWindowsToast(note.title, toastBody);
  const webhookAttempted = await fireWebhook(note);

  if (!isNotificationSilenced()) {
    process.stdout.write("\x07");
    console.log(
      `\n[NOTIFY:${note.level.toUpperCase()}] ${note.title}\n` +
        `  ${note.summary}` +
        (note.briefPath ? `\n  Decision Brief: ${note.briefPath}` : "") +
        (note.nextAction ? `\n  Next action: ${note.nextAction}` : ""),
    );
  }
  return { attentionFile, toastAttempted, webhookAttempted };
}
