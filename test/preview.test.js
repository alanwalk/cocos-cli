import assert from "node:assert/strict";
import test from "node:test";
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
