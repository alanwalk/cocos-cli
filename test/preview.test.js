import assert from "node:assert/strict";
import test from "node:test";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:net";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { getProjectStatePaths, withPreviewProfileLock, withProjectLock } from "../dist/state.js";
import { createProjectFixture } from "./helpers.js";

import { capturePreviewLogs, createPreviewArguments, getBrowserPreviewUrl, openPreviewInBrowser } from "../dist/preview.js";

test("preview uses Funplay's same-host browser URL", () => {
    const preview = getBrowserPreviewUrl({
        mode: "browser",
        localUrl: "http://localhost:7456/",
        url: "http://192.168.1.2:7456/",
    });
    assert.equal(preview.href, "http://localhost:7456/");
    assert.throws(() => getBrowserPreviewUrl({ mode: "gameView" }), { code: "PREVIEW_MODE_REQUIRED" });
    for (const url of ["", "http://192.168.1.2:7456/", "file:///test.html", "http://user:password@localhost:7456/"]) {
        assert.throws(() => getBrowserPreviewUrl({ mode: "browser", url }), { code: "PREVIEW_URL_UNAVAILABLE" });
    }
});

test("preview arguments isolate the project profile and disable sync, extensions and first-run apps", () => {
    const profile = process.platform === "win32" ? "C:\\fixture project\\temp\\cocos-cli\\preview-profile-edge" : "/fixture project/temp/cocos-cli/preview-profile-edge";
    for (const browser of ["edge", "chrome"]) {
        const args = createPreviewArguments(browser, profile);
        for (const flag of ["--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check",
            "--disable-sync", "--disable-extensions", "--disable-default-apps",
            "--disable-component-extensions-with-background-pages", "--disable-background-mode"]) {
            assert(args.includes(flag), flag);
        }
        assert.equal(args.find(value => value.startsWith("--user-data-dir=")), "--user-data-dir=" + profile);
        assert.equal(args.includes("--disable-features=msForceBrowserSignIn"), browser === "edge");
        assert.equal(args.at(-1), "about:blank");
        assert(!args.includes("--no-sandbox"));
    }
});

test("reuse hands only the local URL to the selected browser and never requests isolation or capture", async () => {
    const env = { PATH: "fixture" };
    const url = new URL("http://localhost:7456/?mode=preview&scene=Main");
    for (const name of ["edge", "chrome"]) {
        const browser = { name, path: `fixture ${name}` };
        const calls = [];
        const result = await openPreviewInBrowser(browser, url, env, async (...args) => { calls.push(args); return 789; });
        assert.deepEqual(calls, [[browser.path, [url.href], { env, windowsHide: false }]]);
        assert.deepEqual(result, { logCapture: false, handoff: "requested" });
    }
});

test("reuse fails closed for nonlocal URL or browser launch failure, without a second launch", async () => {
    const browser = { name: "edge", path: "fixture edge" };
    let calls = 0;
    const launch = async () => { calls++; throw new Error("not available"); };
    await assert.rejects(() => openPreviewInBrowser(browser, new URL("https://example.com/"), {}, launch), { code: "PREVIEW_URL_UNAVAILABLE" });
    assert.equal(calls, 0);
    await assert.rejects(() => openPreviewInBrowser(browser, new URL("http://localhost:7456/"), {}, launch), { code: "PREVIEW_BROWSER_OPEN_FAILED" });
    assert.equal(calls, 1);
});

test("preview profile persists, is browser/project-specific, and does not hold the Creator lifecycle lock", async (t) => {
    const first = createProjectFixture(), second = createProjectFixture();
    t.after(() => { first.cleanup(); second.cleanup(); });
    const edge = await withPreviewProfileLock(first.root, "edge", async profile => {
        await writeFile(join(profile, "test-marker"), "profile retained", { flag: "wx" });
        await assert.rejects(() => withPreviewProfileLock(first.root, "edge", () => assert.fail("concurrent")),{ code: "PREVIEW_PROFILE_IN_USE" });
        assert.equal(await withProjectLock(first.root, () => "lifecycle independent", { timeoutMs: 0 }), "lifecycle independent");
        const chrome = await withPreviewProfileLock(first.root, "chrome", path => path);
        assert.notEqual(chrome, profile);
        const other = await withPreviewProfileLock(second.root, "edge", path => path);
        assert.notEqual(other, profile);
        return profile;
    });
    assert.equal(edge, join(getProjectStatePaths(first.root).directory, "preview-profile-edge"));
    assert.equal(await withPreviewProfileLock(first.root, "edge", async path => {
        assert.equal(await readFile(join(path, "test-marker"), "utf8"), "profile retained");
        return path;
    }), edge);
    await assert.rejects(access(join(getProjectStatePaths(first.root).directory, "preview-edge.lock")), { code: "ENOENT" });
});

test("preview refuses symbolic-link profile without changing target", async (t) => {
    const first = createProjectFixture(), second = createProjectFixture();
    t.after(() => { first.cleanup(); second.cleanup(); });
    const { directory } = getProjectStatePaths(first.root);
    await mkdir(directory, { recursive: true });
    const link = join(directory, "preview-profile-edge");
    try {
        await symlink(second.root, link, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
        if (process.platform === "win32" && error.code === "EPERM") return t.skip("Windows 无符号链接权限");
        throw error;
    }
    await assert.rejects(() => withPreviewProfileLock(first.root, "edge", () => assert.fail("unsafe")), { code: "STATE_PATH_UNSAFE" });
    assert.equal(await readFile(join(second.root, "package.json"), "utf8").then(JSON.parse).then(value => value.name), "fixture-project");
});

test("preview refuses a live previous debug port before spawning, and does not send CDP commands", async (t) => {
    const fixture = createProjectFixture();
    t.after(() => fixture.cleanup());
    let received = 0;
    const server = createServer(socket => {
        socket.on("data", buffer => { received += buffer.length; });
        socket.on("error", () => {});
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const port = server.address().port;
    const profile = await withPreviewProfileLock(fixture.root, "edge", async profile => {
        await writeFile(join(profile, "DevToolsActivePort"), `${port}\n/devtools/browser/11111111-1111-4111-8111-111111111111\n`);
        return profile;
    });
    await assert.rejects(() => capturePreviewLogs({
        projectRoot: fixture.root, browser: { name: "edge", path: "do-not-spawn" }, env: process.env,
        url: new URL("http://127.0.0.1:7456/"), onStart: () => assert.fail("spawned"), onCleanupError: () => assert.fail("cleaned previous browser"),
    }), { code: "PREVIEW_PROFILE_IN_USE" });
    assert.equal(received, 0);
    assert.match(await readFile(join(profile, "DevToolsActivePort"), "utf8"), /11111111/);
});

async function captureLauncherHandoff(t, stop = "navigate") {
    const fixture = createProjectFixture();
    const profile = join(getProjectStatePaths(fixture.root).directory, "preview-profile-edge");
    const browserPath = "/devtools/browser/22222222-2222-4222-8222-222222222222";
    const tabPath = "/devtools/page/33333333333333333333333333333333";
    const commands = [];
    const warnings = [];
    let socket, port, launcherExit, closingTab, closeTimer;
    let closeProbes = 0, firstCloseProbeAt;
    const server = createHttpServer((request, response) => {
        const ws = "ws://127.0.0.1:" + port;
        const value = request.url === "/json/version" ? { webSocketDebuggerUrl: ws + browserPath } :
            [{ id: tabPath.split("/").at(-1), type: "page", url: "about:blank", webSocketDebuggerUrl: ws + tabPath }];
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify(value));
    });
    function sendFrame(opcode, value) {
        const data = Buffer.from(value);
        assert(data.length < 126, "fixture only sends short frames");
        socket.write(Buffer.concat([Buffer.from([0x80 | opcode, data.length]), data]));
    }
    server.on("upgrade", (request, connection) => {
        assert.equal(request.url, tabPath);
        socket = connection;
        const accept = createHash("sha1").update(request.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
        socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
        let buffer = Buffer.alloc(0);
        socket.on("data", chunk => {
            buffer = Buffer.concat([buffer, chunk]);
            while (buffer.length >= 6) {
                const opcode = buffer[0] & 15, length = buffer[1] & 127;
                assert(length < 126, "fixture only receives short frames");
                if (buffer.length < 6 + length) break;
                const data = buffer.subarray(6, 6 + length).map((value, index) => value ^ buffer[2 + index % 4]);
                buffer = buffer.subarray(6 + length);
                if (opcode === 8) { socket.end(); break; }
                assert.equal(opcode, 1);
                const { id, method } = JSON.parse(data.toString());
                commands.push(method);
                if (method === "Browser.close") {
                    sendFrame(8, "");
                    server.close();
                } else sendFrame(1, JSON.stringify({ id, result: {} }));
            }
        });
    });
    // Closing the page websocket does not necessarily close the browser's listening socket yet.
    // Start the delayed shutdown only after observing the first cleanup TCP probe.
    server.on("connection", () => {
        if (!closingTab) return;
        if (++closeProbes === 1) {
            firstCloseProbeAt = performance.now();
            if (stop === "tab-delayed") closeTimer = setTimeout(() => server.close(), 300);
        }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
    t.after(async () => {
        clearTimeout(closeTimer);
        socket?.destroy();
        await new Promise(resolve => server.close(resolve));
        fixture.cleanup();
    });

    // A genuine child process exits 0 before its successor publishes the fresh debug endpoint.
    // No actual browser is launched; the loopback test server implements the CDP startup contract.
    const spawn = childProcess.spawn;
    let publish;
    const published = new Promise(resolve => { publish = resolve; });
    const replacement = t.mock.method(childProcess, "spawn", (_command, _args, options) => {
        const child = spawn(process.execPath, ["-e", "process.exit(0)"], options);
        child.once("exit", (code, signal) => {
            launcherExit = [code, signal];
            setTimeout(() => publish(writeFile(join(profile, "DevToolsActivePort"), `${port}\n${browserPath}\n`)), 20);
        });
        return child;
    });
    syncBuiltinESMExports();
    const previousInterruptListeners = new Set(process.listeners("SIGINT"));
    try {
        const result = await capturePreviewLogs({
            projectRoot: fixture.root, browser: { name: "edge", path: "fixture launcher" }, env: process.env,
            url: new URL("http://127.0.0.1:7456/"), timeoutMs: 2000,
            onStart: () => {
                if (stop === "navigate") {
                    sendFrame(1, JSON.stringify({ method: "Page.frameNavigated", params: { frame: { url: "about:blank" } } }));
                } else if (stop === "interrupt") {
                    const listeners = process.listeners("SIGINT").filter(listener => !previousInterruptListeners.has(listener));
                    assert.equal(listeners.length, 1);
                    listeners[0]();
                } else {
                    closingTab = true;
                    sendFrame(8, "");
                }
            },
            onCleanupError: path => warnings.push(path),
        });
        assert.deepEqual(launcherExit, [0, null]);
        return { result, commands, warnings, closeProbes, closeProbeElapsed: performance.now() - firstCloseProbeAt, profile };
    } finally {
        await published;
        replacement.mock.restore();
        syncBuiltinESMExports();
    }
}

test("isolated preview accepts a fresh CDP endpoint after a successful launcher handoff", async (t) => {
    const { result, commands, warnings } = await captureLauncherHandoff(t);
    assert.equal(result.reason, "left-preview");
    assert.deepEqual(commands, ["Runtime.enable", "Log.enable", "Page.enable", "Page.bringToFront", "Page.navigate", "Browser.close"]);
    assert.deepEqual(warnings, []);
});

test("isolated preview confirms delayed listener shutdown after the last tab closes", async (t) => {
    const { result, commands, warnings, closeProbes } = await captureLauncherHandoff(t, "tab-delayed");
    assert.equal(result.reason, "tab-closed");
    assert.deepEqual(commands, ["Runtime.enable", "Log.enable", "Page.enable", "Page.bringToFront", "Page.navigate"]);
    assert(closeProbes >= 1, "the fresh port was still listening at cleanup");
    assert.deepEqual(warnings, []);
});

test("isolated preview warns when the verified browser port keeps listening after the tab closes", { timeout: 6000 }, async (t) => {
    const { result, commands, warnings, closeProbes, closeProbeElapsed, profile } = await captureLauncherHandoff(t, "tab-retained");
    assert.equal(result.reason, "tab-closed");
    assert.deepEqual(commands, ["Runtime.enable", "Log.enable", "Page.enable", "Page.bringToFront", "Page.navigate"]);
    assert(closeProbes >= 2);
    assert(closeProbeElapsed >= 1350, "the persistent listener must be given the bounded shutdown grace period");
    assert.deepEqual(warnings, [profile]);
});

test("isolated preview interrupt still closes the verified browser without a warning", async (t) => {
    const { result, commands, warnings } = await captureLauncherHandoff(t, "interrupt");
    assert.equal(result.reason, "interrupted");
    assert.deepEqual(commands, ["Runtime.enable", "Log.enable", "Page.enable", "Page.bringToFront", "Page.navigate", "Browser.close"]);
    assert.deepEqual(warnings, []);
});

test("isolated preview fails immediately on nonzero launcher exit and bounds a successful exit without a fresh endpoint", async (t) => {
    const fixture = createProjectFixture();
    t.after(() => fixture.cleanup());
    const spawn = childProcess.spawn;
    let exitCode = 7;
    const replacement = t.mock.method(childProcess, "spawn", (_command, _args, options) =>
        spawn(process.execPath, ["-e", `process.exit(${exitCode})`], options));
    syncBuiltinESMExports();
    const capture = () => capturePreviewLogs({
        projectRoot: fixture.root, browser: { name: "edge", path: "fixture launcher" }, env: process.env,
        url: new URL("http://127.0.0.1:7456/"), timeoutMs: 600,
        onStart: () => assert.fail("no fresh endpoint"), onCleanupError: () => assert.fail("no browser to close"),
    });
    const cause = error => error.cause?.cause ?? error.cause;
    try {
        await assert.rejects(capture, error => error.code === "PREVIEW_CAPTURE_FAILED" && cause(error)?.message === "浏览器已经退出");
        exitCode = 0;
        await assert.rejects(capture, error => error.code === "PREVIEW_CAPTURE_FAILED" && cause(error)?.name === "TimeoutError");
    } finally {
        replacement.mock.restore();
        syncBuiltinESMExports();
    }
});
