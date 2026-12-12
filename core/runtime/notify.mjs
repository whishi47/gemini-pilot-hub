// SPDX-License-Identifier: AGPL-3.0-only
import { execBuffered } from "../server/process-utils.mjs";

// 通知只提醒用户查看客户端，不在锁屏上展示页面信息或用户输入。
const title = "Gemini Pilot Hub";
const message = "请返回客户端完成人工确认";
let nextAllowed = 0;

/** 本机每分钟最多请求一次系统通知，返回系统命令受理状态。 */
export async function notifyHandoff(enabled) {
    if (!enabled) { return {notified: false, notificationStatus: "disabled"}; }
    // 合并并发请求，失败同样进入短冷却。
    if (Date.now() < nextAllowed) { return {notified: false, notificationStatus: "rate_limited"}; }
    nextAllowed = Date.now() + 60000;
    const options = {timeout: 6000, shell: false};
    try {
        if (process.platform === "win32") {
            const script = [
                "$ErrorActionPreference='Stop'",
                "$null=[Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]",
                "$xml=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(4)",
                `$xml.GetElementsByTagName('text').Item(0).InnerText='${title} - ${message}'`,
                "$toast=[Windows.UI.Notifications.ToastNotification]::new($xml)",
                "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Microsoft.Windows.PowerShell').Show($toast)"
            ].join(";");
            await execBuffered("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], options);
        } else if (process.platform === "darwin") {
            await execBuffered("osascript", ["-e", `display notification "${message}" with title "${title}"`], options);
        } else {
            await execBuffered("notify-send", [title, message], options);
        }
        return {notified: true, notificationStatus: "submitted"};
    } catch {
        return {notified: false, notificationStatus: "unavailable"};
    }
}
