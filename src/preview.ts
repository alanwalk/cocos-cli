import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { closeSync, openSync, writeSync } from "node:fs";
import { lstat, readFile, readlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { CocosCliError } from "./errors.js";
import { fileIsFile } from "./files.js";
import { isProcessAlive } from "./processes.js";
import { launchDetached } from "./runner.js";
import { withPreviewProfileLock } from "./state.js";

export const PREVIEW_BROWSERS = ["edge", "chrome"] as const;
type BrowserName = typeof PREVIEW_BROWSERS[number];
type Browser = { name: BrowserName; path: string };
type StopReason = "tab-closed" | "left-preview" | "interrupted";
type DebugTab = { id: string; type: string; url: string; webSocketDebuggerUrl?: string };
type LogEntry = { kind: string; text: string; source?: string };

const BROWSERS = {
    edge: {
        windows: ["Microsoft", "Edge", "Application", "msedge.exe"],
        mac: "Microsoft Edge",
        linux: ["microsoft-edge", "microsoft-edge-stable"],
    },
    chrome: {
        windows: ["Google", "Chrome", "Application", "chrome.exe"],
        mac: "Google Chrome",
        linux: ["google-chrome", "google-chrome-stable"],
    },
};
const MAX_LOG_BYTES = 8 * 1024 * 1024;

export function resolvePreviewBrowser(browser: BrowserName | undefined, { platform, env }: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv }): Browser {
    const preferred: BrowserName[] = platform === "win32" ? ["edge", "chrome"] : ["chrome", "edge"];
    const pathEntries = (env.PATH ?? env.Path ?? "").split(delimiter).filter(Boolean);
    for (const name of browser ? [browser] : preferred) {
        const entry = BROWSERS[name];
        let candidates: string[] = [];
        if (platform === "win32") {
            const installRoots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter(Boolean);
            candidates = installRoots.map(root => join(root, ...entry.windows));
            candidates.push(...pathEntries.map(root => join(root, entry.windows.at(-1))));
        } else if (platform === "darwin") {
            candidates.push(join("/Applications", entry.mac + ".app", "Contents", "MacOS", entry.mac));
        } else if (platform === "linux") {
            for (const executable of entry.linux) {
                candidates.push(...pathEntries.map(root => join(root, executable)));
            }
        }
        const path = candidates.find(fileIsFile);
        if (path) return { name, path: resolve(path) };
    }
    throw new CocosCliError(browser ? "找不到已安装的 " + browser : "找不到已安装的 Chrome 或 Edge", { code: "PREVIEW_BROWSER_NOT_FOUND" });
}

export function getBrowserPreviewUrl(data: { mode?: string; localUrl?: string; url?: string } | null) {
    if (data?.mode !== "browser") {
        throw new CocosCliError("请在 Creator 预览工具栏选择浏览器预览模式", { code: "PREVIEW_MODE_REQUIRED" });
    }
    const address = data.localUrl || data.url || "";
    const url = URL.canParse(address) ? new URL(address) : null;
    if (!url || !["http:", "https:"].includes(url.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
        throw new CocosCliError("Funplay 未返回可用的本机浏览器预览地址", { code: "PREVIEW_URL_UNAVAILABLE" });
    }
    return url;
}

/** Hand off to the browser's normal profile singleton, without taking ownership. */
export async function openPreviewInBrowser(browser: Browser, url: URL, env: NodeJS.ProcessEnv, launch = launchDetached) {
    const address = getBrowserPreviewUrl({ mode: "browser", localUrl: url.href });
    try {
        // No profile override, debugging flags, shell, or browser-wide controls.
        // On macOS, open -a could route to another instance using an isolated profile.
        await launch(browser.path, [address.href], { env, windowsHide: false });
    } catch (error) {
        throw new CocosCliError("无法将预览交给 " + browser.name, { code: "PREVIEW_BROWSER_OPEN_FAILED", cause: error });
    }
    return { logCapture: false, handoff: "requested" as const };
}

function sanitizeLog(value: string) {
    return value
        .replace(/\bBearer\s+[A-Za-z0-9_.~+/=-]+/gi, "Bearer [redacted]")
        .replace(/([?&](?:access_token|refresh_token|id_token|token|ticket|session|password|secret|code|key)=)[^&#\s]*/gi, "$1[redacted]")
        .replace(/(["']?(?:accessToken|refreshToken|access_token|refresh_token|id_token|authorization|password|secret|sessionToken|token|apiKey)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;}\]]+)/gi, "$1[redacted]")
        .slice(0, 2200);
}

export function createPreviewArguments(browser: BrowserName, profile: string) {
    return [
        "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
        "--disable-background-mode", "--disable-sync", "--disable-extensions",
        "--disable-default-apps", "--disable-component-extensions-with-background-pages",
        // Microsoft Playwright also disables Edge's forced browser sign-in feature.
        ...(browser === "edge" ? ["--disable-features=msForceBrowserSignIn"] : []),
        "--new-window", "--user-data-dir=" + profile, "about:blank",
    ];
}

async function readActivePort(profile: string) {
    const path = join(profile, "DevToolsActivePort");
    try {
        const info = await lstat(path);
        if (info.isSymbolicLink() || !info.isFile() || info.size > 4096) {
            throw new CocosCliError("预览调试端口文件不安全", { code: "PREVIEW_PROFILE_UNSAFE", details: [path] });
        }
        return await readFile(path, "utf8");
    } catch (error) {
        if (error.code === "ENOENT") return "";
        throw error;
    }
}

function parseActivePort(content: string) {
    const [port, browserPath] = content.trim().split(/\r?\n/);
    if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535 ||
        !/^\/devtools\/browser\/[a-f0-9-]+$/i.test(browserPath ?? "")) return null;
    return { port: Number(port), browserPath };
}

function portInUse(port: number, timeoutMs = 400): Promise<boolean> {
    return new Promise(resolve => {
        const socket = createConnection({ host: "127.0.0.1", port });
        const finish = (occupied: boolean) => { socket.destroy(); resolve(occupied); };
        socket.setTimeout(timeoutMs, () => finish(true));
        socket.once("connect", () => finish(true));
        // Only a confirmed refusal proves the previous port is no longer listening.
        socket.once("error", error => finish((error as NodeJS.ErrnoException).code !== "ECONNREFUSED"));
    });
}

/** The last tab can close before the browser releases its verified DevTools listener. */
async function portRemainsOpen(port: number): Promise<boolean> {
    const deadline = performance.now() + 1500;
    while (true) {
        const remaining = Math.ceil(deadline - performance.now());
        if (remaining <= 0) return true;
        if (!await portInUse(port, Math.min(400, remaining))) return false;
        const wait = Math.min(100, Math.ceil(deadline - performance.now()));
        if (wait <= 0) return true;
        await delay(wait);
    }
}

/** Never attach to a prior browser, even if its CLI owner has exited. */
async function checkProfileAvailable(profile: string) {
    const previous = await readActivePort(profile);
    const endpoint = parseActivePort(previous);
    if (endpoint && await portInUse(endpoint.port)) {
        throw new CocosCliError("专用预览浏览器仍在运行，请先关闭其窗口", { code: "PREVIEW_PROFILE_IN_USE", details: [profile] });
    }
    // Chromium on macOS/Linux records the live singleton owner as a symlink.
    // Do not remove it: the browser alone owns and recovers this lock.
    if (process.platform !== "win32") {
        const owner = await readlink(join(profile, "SingletonLock")).catch(error => {
            if (error.code === "ENOENT" || error.code === "EINVAL") return "";
            throw error;
        });
        const pid = Number(owner.match(/-(\d+)$/)?.[1]);
        if (isProcessAlive(pid)) {
            throw new CocosCliError("专用预览浏览器配置仍被占用", { code: "PREVIEW_PROFILE_IN_USE", details: [profile] });
        }
    }
    return previous;
}

async function findInitialTab(profile: string, previous: string, signal: AbortSignal) {
    while (!signal.aborted) {
        const activePort = await readActivePort(profile);
        const current = activePort !== previous ? parseActivePort(activePort) : null;
        if (current) {
            const endpoint = new URL("http://127.0.0.1:" + current.port);
            const version = await fetch(new URL("/json/version", endpoint), { signal });
            if (version.ok) {
                const { webSocketDebuggerUrl } = await version.json();
                if (webSocketDebuggerUrl !== "ws://" + endpoint.host + current.browserPath) {
                    throw new Error("浏览器调试地址与本次启动记录不匹配");
                }
                const response = await fetch(new URL("/json/list", endpoint), { signal });
                if (!response.ok) throw new Error("浏览器未能列出标签页（HTTP " + response.status + "）");
                const targets: DebugTab[] = await response.json();
                const pages = targets.filter(target => target.type === "page");
                const tab = pages[0];
                if (pages.length === 1 && tab.url === "about:blank" && tab.webSocketDebuggerUrl) {
                    const socketUrl = new URL(tab.webSocketDebuggerUrl);
                    if (socketUrl.protocol !== "ws:" || socketUrl.host !== endpoint.host ||
                        socketUrl.pathname !== "/devtools/page/" + tab.id) {
                        throw new Error("浏览器返回的标签页调试地址与本机端口不匹配");
                    }
                    signal.throwIfAborted();
                    return socketUrl;
                }
            }
        }
        await delay(100, undefined, { signal });
    }
    signal.throwIfAborted();
}

interface DevToolsResponse {
    id: number;
    error?: { message: string };
    result?: { errorText?: string };
}

type DevToolsEvent =
    | { method: "Page.frameNavigated"; params: { frame: { url: string; parentId?: string } } }
    | { method: "Runtime.consoleAPICalled"; params: {
        type: string;
        args: { value?: unknown; description?: string; type: string }[];
        stackTrace?: { callFrames: { url: string; lineNumber: number }[] };
    } }
    | { method: "Runtime.exceptionThrown"; params: {
        exceptionDetails: { exception?: { description?: string }; text: string; url?: string };
    } }
    | { method: "Log.entryAdded"; params: { entry: { source: string; level: string; text: string; url?: string } } };

async function watchTab(socket: WebSocket, url: URL, startup: AbortSignal, interrupt: AbortSignal, writeLog: (entry: LogEntry) => void, onStart: () => void) {
    await once(socket, "open", { signal: startup });
    let finish: (reason: StopReason | Error) => void;
    const finished = new Promise<StopReason | Error>(resolve => { finish = resolve; });
    const interrupted = () => finish("interrupted");
    const closed = () => finish("tab-closed");
    interrupt.addEventListener("abort", interrupted, { once: true });
    socket.addEventListener("close", closed, { once: true });
    const pending = new Map<number, (message: DevToolsResponse) => void>();
    let id = 0;
    let active = false;

    function receive(event: MessageEvent<string>) {
        try {
            const message: DevToolsResponse | DevToolsEvent = JSON.parse(event.data);
            if ("id" in message) {
                pending.get(message.id)?.(message);
                return;
            }
            if (!active) return;
            const { method, params } = message;
            if (method === "Page.frameNavigated" && !params.frame.parentId && new URL(params.frame.url).origin !== url.origin) {
                active = false;
                finish("left-preview");
            } else if (method === "Runtime.consoleAPICalled") {
                const text = params.args.map(argument => argument.value ?? argument.description ?? argument.type).join(" ");
                const frame = params.stackTrace?.callFrames?.[0];
                const source = frame?.url && (frame.url + ":" + (frame.lineNumber + 1));
                writeLog({ kind: "console." + params.type, text, source });
            } else if (method === "Runtime.exceptionThrown") {
                const details = params.exceptionDetails;
                writeLog({ kind: "exception", text: details.exception?.description ?? details.text, source: details.url });
            } else if (method === "Log.entryAdded" && params.entry.source === "network" && params.entry.level === "error") {
                writeLog({ kind: "network.error", text: params.entry.text, source: params.entry.url });
            }
        } catch (error) {
            active = false;
            finish(error);
        }
    }

    async function send(method: string, params: Record<string, unknown> = {}) {
        startup.throwIfAborted();
        const commandId = ++id;
        let abort: () => void;
        const response = new Promise<DevToolsResponse>((resolve, reject) => {
            pending.set(commandId, resolve);
            abort = () => reject(startup.reason);
            startup.addEventListener("abort", abort, { once: true });
        });
        try {
            socket.send(JSON.stringify({ id: commandId, method, params }));
            const outcome = await Promise.race([response, finished]);
            if (typeof outcome === "string") throw new Error("浏览器在预览打开前结束：" + outcome);
            if (outcome instanceof Error) throw outcome;
            if (outcome.error) throw new Error(method + "：" + outcome.error.message);
            return outcome.result;
        } finally {
            pending.delete(commandId);
            startup.removeEventListener("abort", abort);
        }
    }

    socket.addEventListener("message", receive);
    try {
        await send("Runtime.enable");
        await send("Log.enable");
        await send("Page.enable");
        await send("Page.bringToFront");
        active = true;
        const navigation = await send("Page.navigate", { url: url.href });
        if (navigation?.errorText) throw new Error(navigation.errorText);
        onStart();
        const stopped = await finished;
        if (stopped instanceof Error) throw stopped;
        return stopped;
    } finally {
        interrupt.removeEventListener("abort", interrupted);
        socket.removeEventListener("message", receive);
        socket.removeEventListener("close", closed);
    }
}

interface CaptureOptions {
    projectRoot: string;
    url: URL;
    browser: Browser;
    env: NodeJS.ProcessEnv;
    timeoutMs?: number;
    onStart: (path: string) => void;
    onCleanupError: (path: string) => void;
}

export async function capturePreviewLogs(options: CaptureOptions) {
    if (typeof WebSocket !== "function") {
        throw new CocosCliError("预览日志采集需要 Node.js 22 或支持内置 WebSocket 的 Node.js", { code: "PREVIEW_WEBSOCKET_UNAVAILABLE" });
    }
    return withPreviewProfileLock(options.projectRoot, options.browser.name, profile => captureOwnedPreview(options, profile));
}

async function captureOwnedPreview({ url, browser, env, timeoutMs = 15000, onStart, onCleanupError }: CaptureOptions, profile: string) {
    const previous = await checkProfileAvailable(profile);
    const logPath = join(profile, "..", "preview-" + randomUUID() + ".jsonl");
    const log = openSync(logPath, "wx", 0o600);
    const interrupt = new AbortController();
    const interrupted = () => interrupt.abort();
    process.once("SIGINT", interrupted);
    process.once("SIGTERM", interrupted);
    let child: ReturnType<typeof spawn>;
    let exited: Promise<void>;
    let socket: WebSocket;
    let verifiedPort: number;
    let bytes = 0;
    let entries = 0;
    let dropped = 0;
    let reason: StopReason;
    try {
        const startup = AbortSignal.any([interrupt.signal, AbortSignal.timeout(timeoutMs)]);
        const browserExit = new AbortController();
        child = spawn(browser.path, createPreviewArguments(browser.name, profile), { env, windowsHide: false, stdio: "ignore" });
        exited = new Promise(resolve => {
            child.once("exit", (code, signal) => {
                // A successful launcher exit can hand the isolated profile to a new browser process.
                // Only a fresh, verified DevTools endpoint within the original startup deadline is accepted.
                if (code !== 0 || signal) browserExit.abort(new Error("浏览器已经退出"));
                resolve();
            });
            child.once("error", error => {
                browserExit.abort(error);
                resolve();
            });
        });
        const connect = AbortSignal.any([startup, browserExit.signal]);
        const socketUrl = await findInitialTab(profile, previous, connect);
        verifiedPort = Number(socketUrl.port);
        socket = new WebSocket(socketUrl);
        const writeLog = (entry: LogEntry) => {
            const line = JSON.stringify({
                at: new Date().toISOString(), kind: entry.kind, text: sanitizeLog(entry.text),
                source: entry.source && sanitizeLog(entry.source),
            }) + "\n";
            const length = Buffer.byteLength(line);
            if (bytes + length > MAX_LOG_BYTES) {
                dropped++;
                return;
            }
            writeSync(log, line, undefined, "utf8");
            bytes += length;
            entries++;
        };
        reason = await watchTab(socket, url, connect, interrupt.signal, writeLog, () => onStart(logPath));
    } catch (error) {
        if (!interrupt.signal.aborted) {
            throw new CocosCliError("预览日志采集失败", {
                code: "PREVIEW_CAPTURE_FAILED", cause: error, details: [String(error.message ?? error), logPath],
            });
        }
        reason = "interrupted";
    } finally {
        process.removeListener("SIGINT", interrupted);
        process.removeListener("SIGTERM", interrupted);
        closeSync(log);
        if (socket?.readyState === WebSocket.OPEN) {
            const closed = once(socket, "close", { signal: AbortSignal.timeout(1500) }).catch(() => {});
            socket.send(JSON.stringify({ id: 0, method: "Browser.close" }));
            // The launcher may already have exited; wait for the verified browser connection instead.
            await closed;
        }
        if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
        if (child?.pid && child.exitCode === null && !child.signalCode) {
            child.kill();
            await Promise.race([exited, delay(1500, undefined, { ref: false })]);
        }
        // Preserve this isolated profile for the next preview. If its browser
        // still owns the profile, the next invocation will refuse to attach.
        const activePort = await readActivePort(profile).catch(() => "");
        const current = activePort !== previous ? parseActivePort(activePort) : null;
        const verifiedPortOpen = verifiedPort && await portRemainsOpen(verifiedPort);
        const otherPortOpen = current && current.port !== verifiedPort && await portInUse(current.port);
        if ((child?.pid && child.exitCode === null && !child.signalCode) || verifiedPortOpen || otherPortOpen) {
            onCleanupError(profile);
        }
    }
    return { logPath, profilePath: profile, entries, dropped, reason };
}
