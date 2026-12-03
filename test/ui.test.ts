import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { createServer as createTCPServer } from "node:net";
import type { Socket } from "node:net";
import { once } from "node:events";
import { networkInterfaces } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import express from "express";
import { chromium, expect } from "playwright/test";
import type { Browser, Locator, Page, Route } from "playwright";
import { Agent, fetch } from "undici";
import { cleanupTestVectorSpaces } from "./support/vectorCleanup.ts";
import { accentTokens, DEFAULT_ACCENT } from "../client/src/appearance.ts";

test(
  "real browser exercises the independent LoreFerry workspace without paid model calls",
  {
    skip: process.env.LOREFERRY_BROWSER_TESTS !== "true",
    timeout: 180_000,
  },
  async () => {
    const suffix = randomUUID().replace(/-/g, "");
    const testDatabase = `loreferry_test_ui_${suffix}`;
    const testData = path.resolve(`data/test-ui-${suffix}`);
    const previous: Record<string, string | undefined> = {};
    const servers: Array<{
      server: Server;
      sockets: Set<Socket>;
      port: number;
      host: string;
    }> = [];
    const dispatcher = new Agent({ connections: 4 });
    const pageErrors: string[] = [];
    const requestFailures: string[] = [];
    const consoleErrors: string[] = [];
    const screenshotDir = path.resolve("test-results");
    let browser: Browser | undefined;
    let page: Page | undefined;
    let instance:
      | Awaited<
          ReturnType<(typeof import("../src/server/app.ts"))["createApp"]>
        >
      | undefined;
    let storage: typeof import("../src/server/db.ts") | undefined;
    let config:
      | (typeof import("../src/server/config.ts"))["config"]
      | undefined;
    let ownerId = "";
    let embeddingCalls = 0;
    let chatCalls = 0;
    let routingCalls = 0;
    let deletedVectorSpaces = 0;
    const releasedPorts: number[] = [];

    async function listen(server: Server, host = "127.0.0.1") {
      const sockets = new Set<Socket>();
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      server.listen(0, host);
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      servers.push({ server, sockets, port: address.port, host });
      return { url: `http://${host}:${address.port}`, port: address.port };
    }
    async function screenshot(name: string) {
      await page!.screenshot({
        path: path.join(screenshotDir, `ui-${name}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }
    async function choose(trigger: Locator, text: string) {
      await trigger.click();
      await expect(page!.getByRole("listbox")).toBeVisible();
      const option = page!.getByRole("option").filter({ hasText: text }).first();
      await option.hover();
      await expect(option).toBeFocused();
      await expect(option).toHaveAttribute("data-highlighted", "");
      await expect.poll(() => option.evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
      await option.click();
      await expect(page!.getByRole("listbox")).not.toBeVisible();
      await expect(trigger).toBeFocused();
    }
    async function inspectSelectFeedback(trigger: Locator, pendingText: string, screenshotName: string) {
      const initialText = await trigger.innerText();
      await trigger.click();
      const menu = page!.getByRole("listbox");
      await expect(menu).toBeVisible();
      const pending = menu.getByRole("option", { name: pendingText, exact: true });
      await pending.hover();
      await expect(pending).toBeFocused();
      await expect(pending).toHaveAttribute("data-state", "unchecked");
      const selected = menu.locator('[role="option"][data-state="checked"]');
      await expect.poll(async () => {
        const hovered = await pending.evaluate(element => getComputedStyle(element).backgroundColor);
        const checked = await selected.evaluate(element => getComputedStyle(element).backgroundColor);
        return hovered !== checked && hovered !== "rgba(0, 0, 0, 0)";
      }).toBe(true);
      await screenshot(screenshotName);
      const enabled = menu.locator('[role="option"]:not([data-disabled])');
      await page!.keyboard.press("Home");
      await expect(enabled.first()).toBeFocused();
      await page!.keyboard.press("ArrowDown");
      await expect(enabled.nth(1)).toBeFocused();
      await expect(enabled.nth(1)).toHaveAttribute("data-highlighted", "");
      await page!.keyboard.press("Escape");
      await expect(menu).not.toBeVisible();
      await expect(trigger).toBeFocused();
      assert.equal(await trigger.innerText(), initialText, "Hovering or arrowing without confirmation must preserve the selected value");

      // Press the already checked value: exercise press feedback and click
      // confirmation without changing the surrounding form's business state.
      await trigger.click();
      const checked = page!.getByRole("listbox").locator('[role="option"][data-state="checked"]');
      await checked.hover();
      await expect(checked).toBeFocused();
      const before = await checked.boundingBox();
      const hoverColor = await checked.evaluate(element => getComputedStyle(element).backgroundColor);
      await page!.mouse.down();
      try {
        await expect.poll(() => checked.evaluate(element => getComputedStyle(element).backgroundColor)).not.toBe(hoverColor);
        const pressed = await checked.boundingBox();
        assert.equal(pressed?.width, before?.width);
        assert.equal(pressed?.height, before?.height, "Press feedback must not resize an option");
      } finally { await page!.mouse.up(); }
      await expect(page!.getByRole("listbox")).not.toBeVisible();
      await expect(trigger).toBeFocused();
    }
    async function inspectSelectThemes(trigger: Locator, pendingText: string, name: string) {
      const original = await page!.evaluate(() => ({ theme: document.documentElement.dataset.theme, style: document.documentElement.getAttribute("style") }));
      try {
        for (const dark of [false, true]) for (const accent of [DEFAULT_ACCENT, "#2563eb"]) {
          await page!.evaluate(({ dark, tokens }) => {
            document.documentElement.dataset.theme = dark ? "dark" : "light";
            for (const [key, value] of Object.entries(tokens)) document.documentElement.style.setProperty(key, value);
          }, { dark, tokens: accentTokens(accent, dark) });
          await inspectSelectFeedback(trigger, pendingText, `${name}-${dark ? "dark" : "light"}-${accent === DEFAULT_ACCENT ? "green" : "blue"}`);
        }
      } finally {
        await page!.evaluate(({ theme, style }) => {
          if (theme === undefined) delete document.documentElement.dataset.theme;
          else document.documentElement.dataset.theme = theme;
          if (style === null) document.documentElement.removeAttribute("style");
          else document.documentElement.setAttribute("style", style);
        }, original);
      }
    }
    async function categoryTags(dialog: Locator, name: string) {
      await dialog.getByRole("textbox", { name: /适用场景/ }).fill(`${name}相关企业资料、监测记录与许可查询，区别于其他专业资料。`);
      for (let index = 1; index <= 3; index++) await dialog.getByLabel(`示例问题 ${index}`, { exact: false }).fill(`${name}的典型检索问题 ${index} 是什么？`);
    }
    async function noOverflow() {
      assert.ok(
        await page!.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
        "The page must not overflow the viewport horizontally",
      );
    }
    async function filesReady() {
      const end = Date.now() + 30_000;
      while (Date.now() < end) {
        const documents = await storage!.collections.documents
          .find({ ownerId })
          .toArray();
        const failed = documents.find(
          (document) => document.status === "error",
        );
        assert.ok(!failed, failed?.error || "Document indexing failed");
        if (
          documents.length >= 2 &&
          documents.every(
            (document) =>
              document.status === "ready" && !document.indexingRunId,
          )
        )
          return documents;
        await new Promise((resolve) => setTimeout(resolve, 75));
      }
      assert.fail("Browser upload indexing did not finish within 30 seconds");
    }
    try {
      await mkdir(screenshotDir, { recursive: true });
      const stub = await listen(
        createServer(async (request, response) => {
          try {
            assert.equal(
              request.headers.authorization,
              "Bearer browser-fixture-only-key",
            );
            if (request.method === "GET" && request.url === "/v1/models") {
              response
                .writeHead(200, { "content-type": "application/json" })
                .end(
                  JSON.stringify({
                    data: [
                      {
                        id: "gpt-ui-fixture",
                        type: "chat",
                        context_window: 32768,
                      },
                      {
                        id: "text-embedding-ui-fixture",
                        type: "embedding",
                        dimensions: 3,
                      },
                    ],
                  }),
                );
              return;
            }
            const parts: Buffer[] = [];
            for await (const part of request) parts.push(Buffer.from(part));
            const input = JSON.parse(Buffer.concat(parts).toString());
            if (request.url === "/v1/embeddings") {
              embeddingCalls++;
              const texts = input.input as string[];
              response
                .writeHead(200, { "content-type": "application/json" })
                .end(
                  JSON.stringify({
                    model: input.model,
                    data: texts.map((text, index) => ({
                      index,
                      embedding: text.includes("水处理")
                        ? [0, 1, 0]
                        : [1, 0, 0],
                    })),
                  }),
                );
              return;
            }
            assert.equal(request.url, "/v1/chat/completions");
            assert.ok(input.messages.every((message: { content: unknown }) => typeof message.content === "string"),
              "Knowledge routing and answers must keep a text-only provider contract");
            assert.doesNotMatch(JSON.stringify(input.messages), /image_url|input_image|data:image|\/api\/evidence\/[^\s"]+\/preview/,
              "Evidence preview images and URLs must never enter provider messages");
            const prompt = input.messages.at(-1).content as string;
            const data = prompt.startsWith('{') ? JSON.parse(prompt) : {};
            if (Array.isArray(data.passages)) {
              const indices = /unrelated sentinel/i.test(data.query) ? [] : data.passages.map((passage: { index: number }) => passage.index);
              response.writeHead(200, { 'content-type': 'text/event-stream' });
              response.write(`data: ${JSON.stringify({ model: input.model, choices: [{ delta: { content: JSON.stringify(indices) } }] })}\n\n`);
              response.end('data: [DONE]\n\n');
              return;
            }
            if (input.messages.some((message: { role: string; content: string }) => message.role === "system" && message.content.includes("分类路由器"))) {
              routingCalls++;
              const catalog = JSON.parse(input.messages.at(-1).content) as { candidates: Array<{ id: string; name: string }> };
              const selected = catalog.candidates.filter(candidate => !candidate.name.includes("水处理")).slice(0, 10).map(candidate => candidate.id);
              response.writeHead(200, { "content-type": "text/event-stream" });
              response.write(`data: ${JSON.stringify({ model: input.model, choices: [{ index: 0, delta: { content: JSON.stringify({ categoryIds: selected }) } }] })}\n\n`);
              response.end("data: [DONE]\n\n");
              return;
            }
            chatCalls++;
            response.writeHead(200, { "content-type": "text/event-stream" });
            const content = input.messages.some(
              (message: { role: string; content: string }) =>
                message.role === "system" &&
                message.content.includes("<knowledge_evidence>"),
            )
              ? [
                  "根据知识库证据，",
                  "PM2.5 日平均限值为 **75 μg/m³**。",
                  "\n\n| 污染物 | 日平均 | 年平均 | 单位 |\n| --- | --- | --- | --- |\n| PM₂.₅ | 75 | 35 | μg/m³ |\n\n",
                  "来源：[1] 监测指标.md。",
                  "\n\n![外部图片](https://markdown-image.example.test/collect?evidence=private)\n\n![本地图片](/api/markdown-image-probe)",
                ]
              : ["OK"];
            for (const text of content) {
              if (response.destroyed) break;
              response.write(
                `data: ${JSON.stringify({ model: input.model, choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
              );
              await new Promise((resolve) => setTimeout(resolve, 180));
            }
            if (!response.destroyed) response.end("data: [DONE]\n\n");
          } catch {
            if (!response.headersSent) response.writeHead(500);
            response.end();
          }
        }),
      );
      // Loopback/localhost is a secure context and hid the LAN HTTP regression.
      // The temporary app uses an isolated database and binds one local interface.
      const addresses = Object.values(networkInterfaces()).flat().filter(item => item?.family === "IPv4" && !item.internal).map(item => item!.address);
      const configuredHost = new URL(process.env.LOREFERRY_PUBLIC_URL || "http://localhost").hostname;
      const host = addresses.find(address => address === configuredHost) || addresses[0];
      assert.ok(host, "The HTTP-origin browser regression requires a non-loopback IPv4 interface");
      const application = await listen(createServer(), host);
      const browserUrl = application.url;
      const environment = {
        MONGO_DATABASE: testDatabase,
        LEXICAL_INDEX_PREFIX: testDatabase,
        DATA_DIRECTORY: testData,
        LOREFERRY_ALLOW_PRIVATE_PROVIDERS: "true",
        PORT: String(application.port),
        LOREFERRY_PUBLIC_URL: browserUrl,
        LOREFERRY_TEST_MODE: "true",
      };
      for (const [key, value] of Object.entries(environment)) {
        previous[key] = process.env[key];
        process.env[key] = value;
      }
      ({ config } = await import("../src/server/config.ts"));
      storage = await import("../src/server/db.ts");
      assert.equal(new URL(config.mongoUrl).port, "27029");
      assert.equal(config.databaseName, testDatabase);
      await storage.connectDatabase();
      const { createApp } = await import("../src/server/app.ts");
      instance = await createApp(storage.collections);
      const servingApp = express();
      // Serve an isolated build over real HTTP without replacing the live frontend.
      const testFrontend = process.env.LOREFERRY_UI_DIST;
      if (testFrontend) {
        servingApp.use(express.static(path.resolve(testFrontend), { index: false }));
        servingApp.get("/", (_request, response) => response.sendFile(path.resolve(testFrontend, "index.html")));
      }
      servingApp.use(instance.app);
      servers.at(-1)!.server.on("request", servingApp);
      browser = await chromium.launch({
        executablePath: "/usr/bin/google-chrome",
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage"],
      });
      const context = await browser.newContext({
        locale: "zh-CN",
        viewport: { width: 1440, height: 1000 },
        permissions: ["clipboard-read", "clipboard-write"],
      });
      page = await context.newPage();
      page.setDefaultTimeout(10_000);
      page.on("pageerror", (error) => pageErrors.push(error.message));
      page.on("requestfailed", request => requestFailures.push(`${new URL(request.url()).pathname}: ${request.failure()?.errorText}`));
      page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
      await page.goto(browserUrl+"/advanced");
      assert.deepEqual(await page.evaluate(() => ({ secure: window.isSecureContext,
        randomUUID: typeof crypto.randomUUID, randomValues: typeof crypto.getRandomValues })),
      { secure: false, randomUUID: "undefined", randomValues: "function" });
      try {
        await expect(page.getByRole("heading", { name: "欢迎回来" })).toBeVisible();
      } catch (error) {
        console.error("Initial browser state:", await page.locator("body").innerText(), "page errors:", pageErrors, "failed requests:", requestFailures, "console errors:", consoleErrors);
        throw error;
      }
      await screenshot("login-desktop");
      const card = await page.locator(".lf-login-card").boundingBox();
      assert.ok(
        card && Math.abs(card.x + card.width / 2 - 720) < 2,
        "Login form must be horizontally centered",
      );
      await page.getByRole("button", { name: "创建账户", exact: true }).click();
      await page.getByLabel("你的称呼").fill("浏览器验证");
      const email = `ui-${suffix}@example.test`;
      let password = "browser-only-test-password";
      await page.getByTestId("auth-email").fill(email);
      await page.getByTestId("auth-password").fill(password);
      await page.getByTestId("auth-submit").click();
      await expect(page.getByTestId("nav-providers")).toBeVisible();
      ownerId = await page.evaluate(async () => {
        const response = await fetch("/api/auth/me");
        if (!response.ok) throw new Error("The browser session must be authenticated");
        return (await response.json() as { user: { id: string } }).user.id;
      });
      assert.ok(ownerId);
      // A second independent browser displaces the idle first device without a click.
      const displacedNotice = "您的账号已在其他设备登录，当前设备已下线。";
      const signIn = async (target: Page) => {
        await target.getByTestId("auth-email").fill(email);
        await target.getByTestId("auth-password").fill(password);
        await target.getByTestId("auth-submit").click();
        await expect(target.getByTestId("nav-providers")).toBeVisible();
      };
      const firstSessionCookie = (await context.cookies()).find(cookie => cookie.name === "loreferry_session");
      assert.ok(firstSessionCookie);
      const otherContext = await browser.newContext({
        locale: "zh-CN", viewport: { width: 1440, height: 1000 } });
      const otherDevice = await otherContext.newPage();
      await otherDevice.goto(browserUrl+"/advanced");
      await signIn(otherDevice);
      await expect(page.getByText(displacedNotice, { exact: true })).toBeVisible();
      await expect(page.locator(".app-shell")).toHaveCount(0);
      const oldCookie = `loreferry_session=${firstSessionCookie.value}`;
      const denied = await page.request.get(`${browserUrl}/api/knowledge-bases`, { headers: { cookie: oldCookie } });
      assert.equal(denied.status(), 401);
      assert.equal((await denied.json()).code, "SESSION_REPLACED");
      const staleLogout = await page.request.post(`${browserUrl}/api/auth/logout`, { headers: { cookie: oldCookie } });
      assert.equal(staleLogout.status(), 204);
      assert.equal((await otherDevice.request.get(`${browserUrl}/api/auth/me`)).status(), 200, "Stale device logout must leave the new login intact");
      await page.reload();
      await expect(page.getByText(displacedNotice, { exact: true })).toBeVisible();
      await screenshot("session-replaced-login");
      await signIn(page);
      await expect(page.getByText(displacedNotice, { exact: true })).toHaveCount(0);
      await expect(otherDevice.getByText(displacedNotice, { exact: true })).toBeVisible();
      // Temporary disconnection keeps the workspace; reconnect checks its session.
      // Block the event channel explicitly: Chromium offline emulation does not
      // consistently close an already established server-sent-event connection.
      const blockSessionEvents = async (route: Route) => { await route.abort("failed"); };
      await page.route("**/api/auth/events", blockSessionEvents);
      await page.reload();
      await expect(page.getByTestId("nav-providers")).toBeVisible();
      await context.setOffline(true);
      await expect(page.getByTestId("nav-providers")).toBeVisible();
      await signIn(otherDevice);
      await expect(page.getByTestId("nav-providers")).toBeVisible();
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await expect(page.getByText(displacedNotice, { exact: true })).toBeVisible();
      await signIn(page);
      await expect(otherDevice.getByText(displacedNotice, { exact: true })).toBeVisible();
      await page.unroute("**/api/auth/events", blockSessionEvents);
      await page.reload();
      await expect(page.getByTestId("nav-providers")).toBeVisible();
      await otherContext.close();
      await page.getByTestId("nav-providers").click();
      await page.getByTestId("add-provider").click();
      let dialog = page.getByRole("dialog", {
        name: "添加模型服务商",
        exact: true,
      });
      await inspectSelectThemes(dialog.getByRole("combobox").first(), "Ollama", "select-provider-hover");
      await expect(dialog).toBeVisible();
      await dialog.getByLabel(/连接名称/).fill("浏览器测试服务");
      await dialog.getByLabel(/服务地址/).fill(`${stub.url}/v1`);
      await dialog
        .getByLabel("API Key", { exact: false })
        .fill("browser-fixture-only-key");
      await dialog
        .getByRole("textbox", { name: "模型 ID", exact: true })
        .fill("gpt-ui-fixture");
      await dialog
        .getByRole("button", { name: "添加模型", exact: true })
        .click();
      await choose(
        dialog.getByRole("combobox", { name: "模型类型" }),
        "向量模型",
      );
      await dialog
        .getByRole("textbox", { name: "模型 ID", exact: true })
        .fill("text-embedding-ui-fixture");
      await dialog
        .getByRole("button", { name: "添加模型", exact: true })
        .click();
      await dialog
        .getByRole("button", { name: "保存服务商", exact: true })
        .click();
      await expect(dialog).not.toBeVisible();
      const chatSelect = page.getByRole("combobox", { name: "默认聊天模型" });
      await chatSelect.focus();
      await chatSelect.press("ArrowDown");
      await page.keyboard.press("Home");
      await page.keyboard.press("Enter");
      await choose(
        page.getByRole("combobox", { name: "默认向量模型" }),
        "text-embedding-ui-fixture",
      );
      await page.getByTestId("save-model-settings").click();
      await expect(
        page.getByText("默认模型已保存。新建知识库将使用当前向量模型。"),
      ).toBeVisible();
      await page.getByRole("button", { name: "测试向量连接" }).click();
      const vectorResult = page.getByRole("dialog", { name: "向量模型连接成功", exact: true });
      await expect(vectorResult).toBeVisible();
      await expect(
        vectorResult.getByText("向量模型调用成功，返回 3 维向量"),
      ).toBeVisible();
      await expect(vectorResult.getByText("3 维", { exact: true })).toBeVisible();
      await screenshot("model-test-embedding-success");
      await page.keyboard.press("Escape");
      await expect(vectorResult).not.toBeVisible();
      await expect(page.getByRole("button", { name: "测试向量连接" })).toBeFocused();
      await page.getByRole("button", { name: "测试聊天连接" }).click();
      const chatResult = page.getByRole("dialog", { name: "聊天模型连接成功", exact: true });
      await expect(chatResult.getByText("聊天模型调用成功")).toBeVisible();
      await screenshot("model-test-chat-success");
      await chatResult.getByRole("button", { name: "确定", exact: true }).click();
      await expect(chatResult).not.toBeVisible();
      await expect(page.getByRole("button", { name: "测试聊天连接" })).toBeFocused();

      const failConnection = (route: Route) => route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "模型服务暂时无法连接，请检查网络和服务地址。", code: "PROVIDER_UNAVAILABLE" }) });
      await page.route("**/api/providers/*/test", failConnection);
      await page.getByRole("button", { name: "测试聊天连接" }).click();
      const failureResult = page.getByRole("dialog", { name: "聊天模型连接失败", exact: true });
      await expect(failureResult.getByRole("alert")).toContainText("模型服务暂时无法连接");
      await expect(failureResult.getByText("gpt-ui-fixture", { exact: true })).toBeVisible();
      await page.keyboard.press("Tab");
      assert.ok(await failureResult.evaluate(dialog => dialog.contains(document.activeElement)), "Result dialog must retain keyboard focus");
      await screenshot("model-test-chat-failure");
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await noOverflow();
      await screenshot("model-test-failure-mobile-dark");
      await failureResult.getByRole("button", { name: "关闭窗口", exact: true }).click();
      await expect(failureResult).not.toBeVisible();
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(page.getByRole("button", { name: "测试聊天连接" })).toBeFocused();
      await page.getByRole("button", { name: "测试向量连接" }).click();
      const vectorFailure = page.getByRole("dialog", { name: "向量模型连接失败", exact: true });
      await expect(vectorFailure.getByRole("alert")).toBeVisible();
      await vectorFailure.getByRole("button", { name: "确定", exact: true }).click();
      await expect(vectorFailure).not.toBeVisible();
      await page.unroute("**/api/providers/*/test", failConnection);
      await screenshot("providers-desktop");

      await page.getByTestId("nav-knowledge").click();
      await page.getByTestId("create-knowledge-base").click();
      dialog = page.getByRole("dialog", { name: "新建知识库", exact: true });
      await expect(dialog.getByText("增强 PDF 解析", { exact: true })).toHaveCount(0);
      await dialog.getByRole("button", { name: "分块设置", exact: true }).click();
      await expect(dialog.getByRole("checkbox")).toHaveCount(0);
      await dialog.getByLabel(/知识库名称/).fill("环境企业资料");
      await dialog
        .getByLabel("描述", { exact: true })
        .fill("浏览器隔离验证的临时资料，结束后自动清理。");
      const avatarFile = await readFile(new URL("../client/public/favicon-32x32.png", import.meta.url));
      await dialog.getByTestId("knowledge-avatar-file").setInputFiles({ name: "avatar.png", mimeType: "image/png", buffer: avatarFile });
      await expect(dialog.locator(".knowledge-avatar img")).toHaveAttribute("src", /^data:image\/png;base64,/);
      await screenshot("knowledge-create-avatar");
      await dialog
        .getByRole("button", { name: "保存知识库", exact: true })
        .click();
      await expect(dialog).not.toBeVisible();
      await expect(
        page.getByRole("heading", { name: "环境企业资料", exact: true }),
      ).toBeVisible();
      const detailAvatar = page.locator(".knowledge-detail-avatar-button img");
      await expect(detailAvatar).toBeVisible();
      const initialAvatarUrl = await detailAvatar.getAttribute("src");
      assert.match(initialAvatarUrl!, /^\/api\/knowledge-bases\/.+\/avatar\?v=/);
      await expect.poll(() => detailAvatar.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(128);
      await page.getByRole("button", { name: "设置知识库头像", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "知识库设置", exact: true });
      await dialog.getByRole("button", { name: "移除头像", exact: true }).click();
      await expect(dialog.locator(".knowledge-avatar img")).toHaveCount(0);
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(detailAvatar).toHaveAttribute("src", initialAvatarUrl!);
      await expect(page.getByRole("button", { name: "设置知识库头像", exact: true })).toBeFocused();
      await page.getByRole("button", { name: "设置知识库头像", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "知识库设置", exact: true });
      await dialog.getByTestId("knowledge-avatar-file").setInputFiles({ name: "active.svg", mimeType: "image/svg+xml", buffer: Buffer.from("<svg/>") });
      await expect(dialog.getByRole("alert")).toContainText("请选择 PNG、JPG 或 WebP 图片");
      await expect(dialog.locator(".knowledge-avatar img")).toHaveAttribute("src", initialAvatarUrl!);
      const replacement = await page.evaluate(() => {
        const canvas = document.createElement("canvas"); canvas.width = 200; canvas.height = 120;
        const context = canvas.getContext("2d")!;
        context.fillStyle = "#368f81"; context.fillRect(0, 0, 200, 120);
        context.fillStyle = "#c5e5ca"; context.beginPath(); context.arc(100, 60, 34, 0, Math.PI * 2); context.fill();
        return canvas.toDataURL("image/jpeg");
      });
      await dialog.getByTestId("knowledge-avatar-file").setInputFiles({ name: "replacement.jpg", mimeType: "image/jpeg", buffer: Buffer.from(replacement.split(",")[1], "base64") });
      await expect(dialog.locator(".knowledge-avatar img")).toHaveAttribute("src", /^data:image\/png;base64,/);
      await screenshot("knowledge-settings-avatar");
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow();
      await screenshot("knowledge-settings-avatar-mobile");
      await dialog.getByRole("button", { name: "保存知识库", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(detailAvatar).not.toHaveAttribute("src", initialAvatarUrl!);
      await expect.poll(() => detailAvatar.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(128);
      // A new library accepts files immediately, with no category or setup detour.
      await expect(page.locator(".category-main").filter({ hasText: "未分类" })).toBeVisible();
      assert.equal(await storage!.collections.categories.countDocuments({ ownerId }), 0);
      // Forced sign-out bypasses the unfinished-upload navigation guard and its modal.
      await page.locator("input[type=file]").setInputFiles({ name: "尚未提交.txt", mimeType: "text/plain", buffer: Buffer.from("被挤下线时尚未提交的本地文件。") });
      await expect(page.getByRole("dialog", { name: "上传文件", exact: true })).toBeVisible();
      const takeoverContext = await browser.newContext();
      const takeover = await takeoverContext.request.post(`${browserUrl}/api/auth/login`, { data: { email, password } });
      assert.equal(takeover.status(), 200);
      await expect(page.getByText(displacedNotice, { exact: true })).toBeVisible();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      assert.equal(await storage!.collections.documents.countDocuments({ ownerId }), 0);
      await signIn(page);
      await takeoverContext.close();
      await page.getByTestId("nav-knowledge").click();
      await page.getByRole("button", { name: "打开知识库环境企业资料", exact: true }).click();
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        page.getByTestId("upload-documents").click(),
      ]);
      await chooser.setFiles({ name: "直接上传.txt", mimeType: "text/plain", buffer: Buffer.from("无需预先创建分类，即可保存和检索文件。") });
      dialog = page.getByRole("dialog", { name: "上传文件", exact: true });
      await expect(dialog.getByRole("combobox")).toContainText("未分类");
      await expect(dialog.getByRole("button", { name: "开始上传", exact: true })).toBeEnabled();
      await expect(dialog.getByText("上传前请先创建分类。", { exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("group", { name: "筛选上传文件", exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "全部文件", exact: true })).toHaveCount(0);
      await expect(dialog.getByRole("progressbar", { name: "本批文件上传进度", exact: true })).toHaveCount(0);
      await screenshot("upload-dialog-desktop");
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await screenshot("upload-dialog-dark");
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow();
      await screenshot("upload-dialog-mobile");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await dialog.getByRole("button", { name: "开始上传", exact: true }).click();
      await expect(dialog.getByRole("progressbar", { name: "本批文件上传进度", exact: true })).toHaveAttribute("value", "1");
      await dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
      await expect.poll(async () => {
        const document = await storage!.collections.documents.findOne({ ownerId, filename: "直接上传.txt" });
        return document?.status === "ready" && !document.indexingRunId;
      }).toBe(true);
      const uncategorizedUpload = await storage!.collections.documents.findOne({ ownerId, filename: "直接上传.txt" });
      assert.equal(uncategorizedUpload?.categoryId, null);
      await page.getByRole("button", { name: "刷新文件状态", exact: true }).click();
      await page.locator(".category-main").filter({ hasText: "未分类" }).click();
      await expect(page.locator(".document-title")).toContainText("直接上传.txt");
      assert.equal(await page.evaluate(() => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; }), false);
      await screenshot("uncategorized-no-categories");
      await page.setViewportSize({ width: 1920, height: 1080 });
      await noOverflow(); await screenshot("knowledge-detail-wide");
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await screenshot("knowledge-detail-wide-dark");
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow(); await screenshot("uncategorized-no-categories-mobile");
      await expect(page.getByTestId("upload-documents")).toBeInViewport();
      await expect(page.getByRole("button", { name: "返回知识库", exact: true })).toBeInViewport();
      await page.locator(".document-title").click();
      dialog = page.getByRole("dialog", { name: "直接上传.txt", exact: true });
      await expect(dialog.locator("pre")).toContainText("无需预先创建分类");
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await expect(page.locator(".document-title")).toBeFocused();
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByRole("button", { name: "返回知识库", exact: true }).click();
      await expect(page.locator(".knowledge-card")).toHaveCount(1);
      await expect(page.getByRole("dialog", { name: "请先完成文件归类", exact: true })).toHaveCount(0);
      await expect(page.locator(".knowledge-card")).not.toContainText("待归类");
      await page.getByTestId("nav-chat").click();
      await expect(page.getByTestId("nav-chat")).toHaveClass(/active/);
      await page.getByTestId("open-scope").click();
      dialog = page.getByRole("dialog", { name: "选择知识库", exact: true });
      await expect(dialog).not.toContainText("暂不可检索");
      await dialog.locator(".knowledge-picker-option input").check();
      await dialog.getByRole("button", { name: "应用选择", exact: true }).click();
      await page.getByRole("button", { name: "检索", exact: true }).click();
      await page.getByRole("textbox", { name: "输入检索问题", exact: true }).fill("无需预先创建分类，如何保存文件？");
      await page.getByTestId("send-message").click();
      await expect(page.locator(".category-routing-summary")).toContainText("未分类文件参与检索 · 1 份");
      await expect(page.locator(".category-routing-summary")).not.toContainText("本次没有选中分类");
      await expect(page.locator(".evidence-card").first()).toContainText("直接上传.txt");
      await screenshot("uncategorized-retrieval");
      await page.getByTestId("nav-knowledge").click();
      await page.getByRole("button", { name: "打开知识库环境企业资料", exact: true }).click();
      // Bulk deletion uses real owner-checked cleanup against isolated uploads.
      await page.locator("input[type=file]").setInputFiles(["甲", "乙"].map(name => ({
        name: `批量删除-${name}.txt`, mimeType: "text/plain", buffer: Buffer.from(`批量删除验收文件${name}。`),
      })));
      dialog = page.getByRole("dialog", { name: "上传文件", exact: true });
      await dialog.getByRole("button", { name: "开始上传", exact: true }).click();
      await expect(dialog.getByRole("progressbar", { name: "本批文件上传进度", exact: true })).toHaveAttribute("value", "2");
      await dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
      await filesReady();
      const bulkUploads = await storage!.collections.documents.find({ ownerId, filename: /^批量删除-/ }).toArray();
      assert.equal(bulkUploads.length, 2);
      await page.getByRole("button", { name: "刷新文件状态", exact: true }).click();
      for (const document of bulkUploads) await page.getByRole("checkbox", { name: `选择文件${document.filename}`, exact: true }).check();
      const bulkEntry = page.getByRole("button", { name: "批量删除（2）", exact: true });
      await expect(page.locator(".documents-toolbar .document-bulk-delete")).toHaveCount(0);
      await expect(page.locator(".document-selection-bar .document-bulk-delete")).toBeVisible();
      await bulkEntry.click();
      dialog = page.getByRole("dialog", { name: "批量删除文件", exact: true });
      await expect(dialog.getByRole("list", { name: "待删除文件" }).getByRole("listitem")).toHaveCount(2);
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await expect(bulkEntry).toBeFocused();
      assert.equal(await storage!.collections.documents.countDocuments({ ownerId }), 3, "Cancel must preserve all files");
      await bulkEntry.click();
      await dialog.getByRole("button", { name: "确认删除（2）", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(page.locator(".documents-toolbar h2")).toBeFocused();
      await expect(page.getByText("已删除 2 份文件。", { exact: true })).toBeVisible();
      assert.equal(await storage!.collections.documents.countDocuments({ ownerId }), 1, "Unselected file must remain");
      for (const document of bulkUploads) {
        await assert.rejects(readFile(document.filePath), { code: "ENOENT" });
        assert.ok(document.artifactPath);
        await assert.rejects(readFile(document.artifactPath), { code: "ENOENT" });
        const original = await page.request.get(new URL(`/api/documents/${document._id}/file`, page.url()).href);
        assert.equal(original.status(), 404);
      }
      await page.getByRole("button", { name: "删除文件直接上传.txt", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "删除文件", exact: true });
      await dialog.getByRole("button", { name: "确认删除", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect.poll(async () => await storage!.collections.documents.countDocuments({ ownerId, filename: "直接上传.txt" })).toBe(0);
      await expect(page.locator(".category-main").filter({ hasText: "未分类" })).toBeVisible();
      await page
        .getByRole("button", { name: "新建分类", exact: true })
        .first()
        .click();
      dialog = page.getByRole("dialog", { name: "新建文件分类", exact: true });
      await dialog.getByLabel(/分类名称/).fill("大气");
      await expect(dialog.getByRole("button", { name: "创建分类", exact: true })).toBeDisabled();
      await expect(dialog.getByText("类别差异性标签", { exact: true })).toHaveCount(0);
      const scenarioHelp = dialog.getByRole("button", { name: "了解适用场景", exact: true });
      await scenarioHelp.hover();
      await expect(dialog.getByRole("tooltip")).toContainText("与其他分类的区别");
      assert.equal(await scenarioHelp.evaluate(element => getComputedStyle(element).outlineStyle), "none");
      await scenarioHelp.focus();
      assert.equal(await scenarioHelp.evaluate(element => getComputedStyle(element).outlineStyle), "none");
      await page.keyboard.press("Escape");
      await expect(dialog).toBeVisible();
      await dialog.getByRole("button", { name: "了解类别示例问题", exact: true }).hover();
      await expect(dialog.getByRole("tooltip")).toContainText("至少 3 个不同的问题");
      await screenshot("category-routing-help");
      await dialog.getByRole("button", { name: "了解类别示例问题", exact: true }).focus();
      await page.keyboard.press("Escape");
      await expect(dialog.getByRole("tooltip")).not.toBeVisible();
      await expect(dialog).toBeVisible();
      await dialog.getByLabel(/分类名称/).hover();
      await categoryTags(dialog, "大气");
      await dialog.getByLabel("示例问题 3", { exact: false }).fill("大气的典型检索问题 1 是什么？");
      await expect(dialog.getByRole("button", { name: "创建分类", exact: true })).toBeDisabled();
      await dialog.getByLabel("示例问题 3", { exact: false }).fill("大气的典型检索问题 3 是什么？");
      await dialog.getByRole("button", { name: "添加示例问题", exact: true }).click();
      await dialog.getByRole("textbox", { name: /示例问题 4/ }).fill("大气排口位于何处？");
      await dialog.getByRole("button", { name: "移除示例问题 4", exact: true }).click();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("button", { name: "创建分类", exact: true })).toBeEnabled();
      await screenshot("category-routing-form");
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow();
      await screenshot("category-routing-form-mobile");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await dialog
        .getByRole("button", { name: "创建分类", exact: true })
        .click();
      await expect(dialog).not.toBeVisible();
      await page.locator(".category-row").filter({ hasText: "大气" }).hover();
      await page
        .getByRole("button", { name: "编辑分类大气", exact: true })
        .click();
      dialog = page.getByRole("dialog", {
        name: "编辑文件分类",
        exact: true,
      });
      await dialog.getByLabel(/分类名称/).fill("大气企业");
      await dialog
        .getByRole("button", { name: "保存分类", exact: true })
        .click();
      await expect(dialog).not.toBeVisible();
      await page
        .locator(".category-name")
        .filter({ hasText: "大气企业" })
        .click();
      await page
        .getByRole("button", { name: "新建分类", exact: true })
        .first()
        .click();
      dialog = page.getByRole("dialog", { name: "新建文件分类", exact: true });
      await expect(dialog.getByRole("combobox")).toContainText("大气企业");
      await inspectSelectThemes(dialog.getByRole("combobox"), "顶层分类", "select-category-hover");
      await expect(dialog).toBeVisible();
      await dialog.getByLabel(/分类名称/).fill("监测资料");
      await categoryTags(dialog, "监测资料");
      await dialog
        .getByRole("button", { name: "创建分类", exact: true })
        .click();
      await expect(dialog).not.toBeVisible();
      await page
        .getByRole("button", { name: "新建分类", exact: true })
        .first()
        .click();
      dialog = page.getByRole("dialog", { name: "新建文件分类", exact: true });
      await dialog.getByLabel(/分类名称/).fill("水处理");
      await categoryTags(dialog, "水处理");
      await choose(dialog.getByRole("combobox"), "顶层分类");
      await dialog
        .getByRole("button", { name: "创建分类", exact: true })
        .click();
      await expect(dialog).not.toBeVisible();
      await page
        .locator(".category-name")
        .filter({ hasText: "大气企业" })
        .click();
      // A large selection stays bounded in the DOM, uploads two at a time, and retries only failures.
      const batchAttempts = new Map<string, string[]>();
      let inFlightUploads = 0, maximumUploads = 0;
      const batchUpload = async (route: Route) => {
        if (route.request().method() !== "POST") { await route.continue(); return; }
        const body = route.request().postData() || "";
        const filename = /filename="(batch-[0-9]+\.txt)"/.exec(body)?.[1];
        assert.ok(filename);
        const ids = /name="uploadIds"\r\n\r\n([^\r\n]+)/.exec(body)?.[1];
        assert.ok(ids, "Each upload carries a stable idempotency ID");
        const id = JSON.parse(ids)[0];
        const attempts = batchAttempts.get(filename) || [];
        attempts.push(id); batchAttempts.set(filename, attempts);
        inFlightUploads++; maximumUploads = Math.max(maximumUploads, inFlightUploads);
        await new Promise(resolve => setTimeout(resolve, 80));
        try {
          if (filename === "batch-7.txt" && attempts.length === 1) await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "临时上传失败，可复制这条信息。" }) });
          else await route.fulfill({ status: 202, contentType: "application/json", body: "[]" });
        } finally { inFlightUploads--; }
      };
      await page.route("**/api/knowledge-bases/*/documents", batchUpload);
      await page.locator("input[type=file]").setInputFiles(Array.from({ length: 43 }, (_, index) => ({ name: `batch-${index}.txt`, mimeType: "text/plain", buffer: Buffer.from(`批量验证 ${index}`) })));
      dialog = page.getByRole("dialog", { name: "上传文件", exact: true });
      await expect(dialog.locator(".upload-file-list > div")).toHaveCount(40);
      await expect(dialog.getByRole("group", { name: "筛选上传文件", exact: true })).toHaveCount(0);
      await screenshot("upload-batch-desktop");
      await dialog.getByRole("button", { name: "下一页上传文件", exact: true }).click();
      await expect(dialog.locator(".upload-file-list > div")).toHaveCount(3);
      await dialog.getByRole("button", { name: "开始上传", exact: true }).click();
      await dialog.getByRole("button", { name: "后台上传", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await page.getByTestId("nav-chat").click();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("alert")).toContainText("还有未上传完成的文件");
      await expect(dialog.getByRole("progressbar", { name: "本批文件上传进度", exact: true })).toHaveAttribute("value", "42", { timeout: 15_000 });
      await expect(dialog.getByRole("button", { name: "重试失败文件", exact: true })).toBeEnabled();
      await dialog.getByRole("button", { name: "仅看失败（1）", exact: true }).click();
      await expect(dialog.getByRole("button", { name: "仅看失败（1）", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(dialog.locator(".upload-file-list > div")).toHaveCount(1);
      await expect(dialog.locator(".upload-file-error")).toContainText("临时上传失败");
      assert.equal(await dialog.locator(".upload-file-error").evaluate(element => getComputedStyle(element).userSelect), "text");
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow(); await screenshot("batch-upload-mobile");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await dialog.getByRole("button", { name: "重试失败文件", exact: true }).click();
      await expect(dialog.getByRole("progressbar", { name: "本批文件上传进度", exact: true })).toHaveAttribute("value", "43");
      await expect(dialog.getByRole("group", { name: "筛选上传文件", exact: true })).toHaveCount(0);
      await expect(dialog.locator(".upload-file-list > div")).toHaveCount(40);
      await expect(dialog.locator(".upload-pagination")).toContainText("第 1 / 2 页");
      assert.equal(maximumUploads, 2);
      assert.equal(batchAttempts.size, 43);
      for (const [filename, attempts] of batchAttempts) {
        assert.equal(attempts.length, filename === "batch-7.txt" ? 2 : 1);
        assert.equal(new Set(attempts).size, 1, "Retry must reuse the original upload ID");
      }
      await dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
      await expect(dialog).not.toBeVisible();
      await expect(page.locator(".upload-session-bar")).toHaveCount(0);
      await page.unroute("**/api/knowledge-bases/*/documents", batchUpload);

      // File management fetches and renders only one page, including filtered searches.
      const category = await storage!.collections.categories.findOne({ ownerId, name: "大气企业" });
      assert.ok(category);
      const mockDocuments = Array.from({ length: 43 }, (_, index) => ({ id: `paged-fixture-${index}`, filename: `分页-${index}.txt`, bytes: 20, status: "ready", chunkCount: 1, createdAt: new Date().toISOString(), categoryId: category._id }));
      const documentListing = async (route: Route) => {
        if (route.request().method() !== "GET") { await route.continue(); return; }
        const url = new URL(route.request().url());
        assert.equal(url.searchParams.get("paginated"), "1");
        assert.equal(url.searchParams.get("pageSize"), "40");
        const pageNumber = Number(url.searchParams.get("page") || "1");
        const matching = mockDocuments.filter(document => document.filename.includes(url.searchParams.get("search") || ""));
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ items: matching.slice((pageNumber - 1) * 40, pageNumber * 40), total: matching.length, page: pageNumber, pageSize: 40, summary: { total: mockDocuments.length, ready: mockDocuments.length, processing: 0, unclassified: 0, categoryCounts: { [category._id]: mockDocuments.length } } }) });
      };
      await page.route("**/api/knowledge-bases/*/documents?*", documentListing);
      await page.getByRole("button", { name: "刷新文件状态", exact: true }).click();
      await expect(page.locator(".document-table tbody tr")).toHaveCount(40);
      await screenshot("knowledge-many-files");
      const selectPage = page.getByRole("checkbox", { name: "全选当前页文件", exact: true });
      await page.getByRole("checkbox", { name: "选择文件分页-0.txt", exact: true }).check();
      assert.equal(await selectPage.evaluate(input => (input as HTMLInputElement).indeterminate), true);
      await selectPage.check();
      await expect(page.locator(".document-selection-bar")).toContainText("已选 40 份文件");
      await page.getByRole("button", { name: "下一页文件", exact: true }).click();
      await expect(page.locator(".document-table tbody tr")).toHaveCount(3);
      await expect(selectPage).not.toBeChecked();
      await selectPage.check();
      await expect(page.locator(".document-selection-bar")).toContainText("已选 43 份文件");
      await selectPage.uncheck();
      await expect(page.locator(".document-selection-bar")).toContainText("已选 40 份文件");
      await page.getByRole("checkbox", { name: "选择文件分页-42.txt", exact: true }).check();
      await page.getByRole("button", { name: "批量删除（41）", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "批量删除文件", exact: true });
      await expect(dialog.getByRole("listitem")).toHaveCount(41);
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await page.getByPlaceholder("搜索文件名称", { exact: true }).fill("分页-42");
      await expect(page.locator(".document-bulk-delete")).toHaveCount(0);
      await expect(page.locator(".document-selection-bar")).toHaveCount(0);
      await expect(page.locator(".document-table tbody tr")).toHaveCount(1);
      await expect(page.locator(".document-table tbody")).toContainText("分页-42.txt");
      await page.getByPlaceholder("搜索文件名称", { exact: true }).fill("");
      await expect(page.locator(".document-table tbody tr")).toHaveCount(40);
      await selectPage.focus();
      await page.keyboard.press("Space");
      await expect(selectPage).toBeChecked();
      await page.getByRole("button", { name: "取消选择", exact: true }).click();
      await expect(selectPage).not.toBeChecked();
      // Last-page deletion exercises bounded concurrency, partial failure and retry.
      await page.getByRole("button", { name: "下一页文件", exact: true }).click();
      await expect(page.locator(".document-table tbody tr")).toHaveCount(3);
      await selectPage.check();
      await screenshot("bulk-delete-selection");
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow();
      await expect(page.locator(".document-selection-bar .document-bulk-delete")).toBeVisible();
      await screenshot("bulk-delete-selection-mobile");
      await page.setViewportSize({ width: 1440, height: 1000 });
      const deleteAttempts = new Map<string, number>();
      let activeDeletes = 0, maximumDeletes = 0;
      let finishDeletes!: () => void;
      const deleteGate = new Promise<void>(resolve => { finishDeletes = resolve; });
      const deleteFixture = async (route: Route) => {
        if (route.request().method() !== "DELETE") { await route.continue(); return; }
        const id = new URL(route.request().url()).pathname.split("/").at(-1)!;
        deleteAttempts.set(id, (deleteAttempts.get(id) ?? 0) + 1);
        activeDeletes++; maximumDeletes = Math.max(maximumDeletes, activeDeletes);
        await deleteGate;
        await new Promise(resolve => setTimeout(resolve, 75));
        activeDeletes--;
        if (id === "paged-fixture-41" && deleteAttempts.get(id) === 1) {
          await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "TEST_DELETE_RETRY", error: "测试清理暂不可用，请重试。" }) });
        } else {
          mockDocuments.splice(mockDocuments.findIndex(document => document.id === id), 1);
          // Idempotent removal if another browser already deleted a selected file.
          if (id === "paged-fixture-42") await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ code: "DOCUMENT_NOT_FOUND", error: "文件不存在。" }) });
          else await route.fulfill({ status: 204 });
        }
      };
      await page.route("**/api/documents/paged-fixture-*", deleteFixture);
      await page.getByRole("button", { name: "批量删除（3）", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "批量删除文件", exact: true });
      await screenshot("bulk-delete-confirm");
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await screenshot("bulk-delete-confirm-dark");
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow(); await screenshot("bulk-delete-confirm-mobile");
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.setViewportSize({ width: 1440, height: 1000 });
      await dialog.getByRole("button", { name: "确认删除（3）", exact: true }).click();
      await expect.poll(() => activeDeletes).toBe(2);
      await expect(dialog.getByRole("progressbar", { name: "批量删除进度", exact: true })).toHaveAttribute("value", "0");
      await expect(dialog.getByRole("button", { name: "取消", exact: true })).toBeDisabled();
      await page.keyboard.press("Escape");
      await dialog.getByRole("button", { name: "关闭窗口", exact: true }).click();
      await expect(dialog).toBeVisible();
      assert.equal(await page.evaluate(() => { const event = new Event("beforeunload", { cancelable: true }); window.dispatchEvent(event); return event.defaultPrevented; }), true);
      finishDeletes();
      await expect(dialog).toContainText("已删除 2 份，1 份未完成");
      await expect(dialog.getByRole("button", { name: "重试失败项（1）", exact: true })).toBeEnabled();
      await expect(page.locator(".document-selection-bar")).toContainText("已选 1 份文件");
      await screenshot("bulk-delete-partial-failure");
      await dialog.getByRole("button", { name: "重试失败项（1）", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(page.locator(".document-table tbody tr")).toHaveCount(40);
      await expect(page.locator(".documents-footer")).toContainText("第 1 / 1 页");
      await expect(page.locator(".document-bulk-delete")).toHaveCount(0);
      assert.equal(maximumDeletes, 2);
      assert.deepEqual(Object.fromEntries(deleteAttempts), { "paged-fixture-40": 1, "paged-fixture-41": 2, "paged-fixture-42": 1 });
      await page.unroute("**/api/documents/paged-fixture-*", deleteFixture);
      await page.unroute("**/api/knowledge-bases/*/documents?*", documentListing);
      await page.getByRole("button", { name: "刷新文件状态", exact: true }).click();
      await expect(page.locator(".document-table tbody tr")).toHaveCount(0);

      await page.locator("input[type=file]").setInputFiles([
        {
          name: "监测指标.md",
          mimeType: "text/markdown",
          buffer: Buffer.from(
            "# 大气监测\n\n| 污染物 | 日平均 | 年平均 |\n| --- | --- | --- |\n| PM2.5 | 75 | 35 |\n\n单位为 μg/m³。",
          ),
        },
        {
          name: "水处理.txt",
          mimeType: "text/plain",
          buffer: Buffer.from(
            "水处理文档。废水每月监测一次。WATER_SCOPE_SENTINEL",
          ),
        },
      ]);
      dialog = page.getByRole("dialog", { name: "上传文件", exact: true });
      await dialog
        .getByRole("button", { name: "开始上传", exact: true })
        .click();
      await expect(dialog.getByRole("progressbar", { name: "本批文件上传进度", exact: true })).toHaveAttribute("value", "2");
      await dialog.getByRole("button", { name: "关闭", exact: true }).last().click();
      await expect(dialog).not.toBeVisible();
      await filesReady();
      await page
        .getByRole("button", { name: "刷新文件状态", exact: true })
        .click();
      await expect(page.locator(".upload-session-bar")).toHaveCount(0);
      await page
        .getByRole("button", { name: "调整文件分类水处理.txt", exact: true })
        .click();
      dialog = page.getByRole("dialog", { name: "调整文件分类", exact: true });
      await choose(dialog.getByRole("combobox"), "水处理");
      await dialog
        .getByRole("button", { name: "保存分类", exact: true })
        .click();
      await expect(dialog).not.toBeVisible();
      await expect(
        page.locator(".document-title").filter({ hasText: "水处理.txt" }),
      ).toHaveCount(0);
      await page
        .getByRole("button", { name: "调整文件分类监测指标.md", exact: true })
        .click();
      dialog = page.getByRole("dialog", { name: "调整文件分类", exact: true });
      await choose(dialog.getByRole("combobox"), "监测资料");
      await dialog
        .getByRole("button", { name: "保存分类", exact: true })
        .click();
      await expect(dialog).not.toBeVisible();
      await page
        .getByRole("button", { name: "预览监测指标.md", exact: true })
        .click();
      dialog = page.getByRole("dialog", { name: "监测指标.md", exact: true });
      await expect(dialog.locator("pre")).toContainText("75");
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await screenshot("knowledge-desktop");

      // Moving either direction only changes metadata; uncategorized files never block navigation.
      const categorizedDocument = await storage!.collections.documents.findOne({ ownerId, filename: "监测指标.md" });
      assert.ok(categorizedDocument);
      const beforeMoveEmbeddings = embeddingCalls;
      await page.getByRole("button", { name: "调整文件分类监测指标.md", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "调整文件分类", exact: true });
      await choose(dialog.getByRole("combobox"), "未分类");
      await dialog.getByRole("button", { name: "保存分类", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await page.locator(".category-main").filter({ hasText: "未分类" }).click();
      await expect(page.locator(".document-title")).toContainText("监测指标.md");
      const moved = await storage!.collections.documents.findOne({ _id: categorizedDocument._id, ownerId });
      assert.equal(moved?.categoryId, null);
      assert.equal(moved?.revision, categorizedDocument.revision);
      assert.equal(moved?.artifactPath, categorizedDocument.artifactPath);
      assert.equal(moved?.indexingRunId, undefined);
      assert.equal(embeddingCalls, beforeMoveEmbeddings);
      // Orphaned legacy category references use the same folder, label and move default.
      await storage!.collections.documents.updateOne({ _id: categorizedDocument._id, ownerId }, { $set: { categoryId: "missing-category-reference" } });
      await page.getByRole("button", { name: "刷新文件状态", exact: true }).click();
      await expect(page.locator(".document-title").filter({ hasText: "监测指标.md" }).locator("small")).toContainText("未分类");
      await page.getByRole("button", { name: "调整文件分类监测指标.md", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "调整文件分类", exact: true });
      await expect(dialog.getByRole("combobox")).toContainText("未分类");
      await page.keyboard.press("Escape");
      // An existing revision can stay available while its replacement is processed.
      await storage!.collections.documents.updateOne({ _id: categorizedDocument._id, ownerId }, { $set: { indexingRunId: randomUUID() } });
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await expect(page.locator(".knowledge-processing-summary")).toContainText("正在处理 1 份", { timeout: 8000 });
      await expect(page.locator(".knowledge-processing-summary")).toContainText("含重处理 1 份");
      await expect(page.getByTestId("nav-knowledge").locator(".nav-processing")).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow();
      await expect(page.locator(".mobile-nav-processing")).toBeVisible();
      await expect(page.locator(".knowledge-processing-summary")).toBeVisible();
      await page.setViewportSize({ width: 1440, height: 1000 });
      await screenshot("uncategorized-documents-desktop");
      await page.getByRole("button", { name: "返回知识库", exact: true }).click();
      await expect(page.locator(".knowledge-card")).toHaveCount(1);
      await expect(page.locator(".knowledge-card-processing")).toBeVisible();
      await page.getByTestId("nav-chat").click();
      await expect(page.getByTestId("nav-knowledge").locator(".nav-processing")).toBeVisible();
      await storage!.collections.documents.updateOne({ _id: categorizedDocument._id, ownerId }, { $unset: { indexingRunId: "" } });
      await expect(page.getByTestId("nav-knowledge").locator(".nav-processing")).toHaveCount(0, { timeout: 10000 });
      await page.getByTestId("nav-knowledge").click();
      await expect(page.locator(".knowledge-card-processing")).toHaveCount(0);
      await screenshot("knowledge-cards");
      await page.getByPlaceholder("搜索知识库名称", { exact: true }).fill("不存在的知识库");
      await expect(page.locator(".knowledge-card")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "没有匹配的知识库", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "清空搜索", exact: true }).click();
      await expect(page.locator(".knowledge-card")).toHaveCount(1);
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow(); await screenshot("knowledge-cards-compact-mobile");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByRole("button", { name: "打开知识库环境企业资料", exact: true }).click();
      await page.getByTestId("nav-chat").click();
      await expect(page.getByTestId("nav-chat")).toHaveClass(/active/);
      await page.evaluate(() => { window.location.hash = "/knowledge"; });
      await expect(page.getByTestId("nav-knowledge")).toHaveClass(/active/);
      await page.evaluate(() => { window.location.hash = "/chat"; });
      await expect(page.getByTestId("nav-chat")).toHaveClass(/active/);
      await expect(page.getByRole("dialog", { name: "请先完成文件归类", exact: true })).toHaveCount(0);
      await page.getByTestId("nav-knowledge").click();
      await page.getByRole("button", { name: "打开知识库环境企业资料", exact: true }).click();
      await page.locator(".category-main").filter({ hasText: "未分类" }).click();
      await page.getByRole("button", { name: "调整文件分类监测指标.md", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "调整文件分类", exact: true });
      await choose(dialog.getByRole("combobox"), "监测资料");
      await dialog.getByRole("button", { name: "保存分类", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(page.locator(".category-main.active")).toContainText("未分类");
      await expect(page.locator(".document-title")).toHaveCount(0);
      const restored = await storage!.collections.documents.findOne({ _id: categorizedDocument._id, ownerId });
      assert.equal(restored?.categoryId, categorizedDocument.categoryId);
      assert.equal(restored?.revision, categorizedDocument.revision);
      assert.equal(embeddingCalls, beforeMoveEmbeddings);
      for (const [index, title] of ["空气质量评价方法", "PM2.5 监测要求", "排放限值与适用范围"].entries()) {
        const timestamp = new Date(Date.now() - (index + 1) * 60_000).toISOString();
        await storage!.collections.conversations.insertOne({ _id: randomUUID(), ownerId, title,
          scope: { knowledgeBaseIds: [categorizedDocument.knowledgeBaseId] }, messages: [], createdAt: timestamp, updatedAt: timestamp });
      }
      await page.getByTestId("nav-chat").click();
      await expect(page.getByRole("combobox", { name: "检索策略" })).toHaveCount(0);
      await expect(page.getByText("Evidence-grounded", { exact: true })).toHaveCount(0);
      await expect(page.locator(".chat-history")).toBeVisible();
      await expect(page.locator(".chat-header .history-desktop-toggle")).toHaveCount(0);
      await expect(page.locator(".chat-welcome button")).toHaveCount(0);
      await expect(page.getByTestId("new-chat")).toHaveText("开始新对话");
      await expect(page.locator(".composer-model")).toContainText("聊天模型：");
      const historyFooter = page.locator(".history-bottom");
      assert.ok((await historyFooter.boundingBox())!.height < 64, "The book and two-line motto stay compact");
      const iconBounds = (await historyFooter.locator("svg").boundingBox())!;
      const mottoBounds = (await historyFooter.locator("strong").boundingBox())!;
      assert.ok(Math.abs(iconBounds.y + iconBounds.height / 2 - mottoBounds.y - mottoBounds.height / 2) < 2, "The book sits beside the motto");
      await expect(page.locator(".history-item + .history-item").first()).toBeVisible();
      assert.equal(await page.locator(".history-item + .history-item").first().evaluate(node => getComputedStyle(node, "::before").height), "1px");
      await screenshot("chat-welcome-expanded");
      await page.locator(".welcome-features > div").first().hover();
      await screenshot("chat-feature-hover");
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(await page.locator(".welcome-emblem").evaluate(element => getComputedStyle(element).animationName), "none", "The welcome logo respects reduced-motion preferences");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.getByRole("textbox", { name: "向知识库提问", exact: true }).fill("折叠时保留未发送的问题");
      await page.getByRole("button", { name: "收起对话记录", exact: true }).click();
      await expect(page.locator(".chat-history .history-list")).not.toBeVisible();
      await expect(page.getByRole("button", { name: "展开对话记录", exact: true })).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByRole("button", { name: "展开对话记录", exact: true })).toBeFocused();
      await expect(page.getByRole("textbox", { name: "向知识库提问", exact: true })).toHaveValue("折叠时保留未发送的问题");
      await page.getByTestId("new-chat").click();
      await expect(page.getByRole("textbox", { name: "向知识库提问", exact: true })).toHaveValue("");
      await expect(page.getByRole("textbox", { name: "向知识库提问", exact: true })).toBeFocused();
      await screenshot("chat-welcome-collapsed");
      await page.setViewportSize({ width: 1920, height: 1080 });
      await noOverflow(); await screenshot("chat-welcome-wide");
      await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await screenshot("chat-welcome-wide-dark");
      await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
      await page.reload();
      await expect(page.getByRole("button", { name: "展开对话记录", exact: true })).toBeVisible();
      await expect(page.locator(".chat-history .history-list")).not.toBeVisible();
      await expect(page.getByTestId("new-chat")).toBeVisible();
      await page.getByRole("button", { name: "检索", exact: true }).click();
      await expect(page.getByRole("button", { name: "检索", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("button", { name: "对话", exact: true })).toHaveAttribute("aria-pressed", "false");
      await expect(page.getByRole("heading", { name: "检索自测", exact: true })).toBeVisible();
      await expect(page.getByText("Retrieval only", { exact: true })).toHaveCount(0);
      await expect(page.locator(".chat-history .history-list")).not.toBeVisible();
      await screenshot("chat-search-mode-capsule");
      await page.getByRole("button", { name: "对话", exact: true }).click();
      await page.getByRole("button", { name: "展开对话记录", exact: true }).press("Enter");
      await expect(page.locator(".chat-history .history-list")).toBeVisible();
      await expect(page.getByRole("button", { name: "收起对话记录", exact: true })).toHaveAttribute("aria-expanded", "true");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await page.getByTestId("open-scope").click();
      dialog = page.getByRole("dialog", { name: "选择知识库", exact: true });
      await expect(dialog.locator(".category-check")).toHaveCount(0);
      await expect(dialog.locator(".document-check")).toHaveCount(0);
      await dialog.getByPlaceholder("搜索知识库名称", { exact: true }).fill("不存在的知识库");
      await expect(dialog.locator(".knowledge-picker-option")).toHaveCount(0);
      await expect(dialog.getByText("没有找到知识库。", { exact: true })).toBeVisible();
      await dialog.getByRole("button", { name: "清空搜索", exact: true }).click();
      await dialog.locator(".knowledge-picker-option input").check();
      await screenshot("knowledge-picker-compact-desktop");
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(page.getByTestId("open-scope")).toBeFocused();
      await page.getByTestId("open-scope").click();
      await expect(dialog.locator(".knowledge-picker-option input")).not.toBeChecked();
      await dialog.locator(".knowledge-picker-option input").check();
      await dialog.getByRole("button", { name: "应用选择", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await page
        .getByRole("textbox", { name: "向知识库提问", exact: true })
        .fill("PM2.5 日平均限值是多少？");
      const markdownImageRequests: string[] = [];
      const imageProbe = (url: string) => url.includes('markdown-image.example.test') || url.includes('/api/markdown-image-probe');
      await page.route(url => imageProbe(url.href), route => route.fulfill({ status: 204 }));
      page.on('request', request => { if (imageProbe(request.url())) markdownImageRequests.push(request.url()); });
      await page.getByTestId("send-message").click();
      await expect(
        page.locator(".message-assistant .markdown-body"),
      ).toContainText("75 μg/m³");
      await expect(page.locator(".message-user .message-role").first()).toHaveText("浏览器验证");
      await expect(
        page.getByRole("button", { name: "停止生成", exact: true }),
      ).not.toBeVisible();
      await expect(page.locator('.message-assistant .markdown-body img')).toHaveCount(0);
      await expect(page.locator('.message-assistant .markdown-body')).toContainText('[图片：外部图片]');
      await expect(page.locator('.message-assistant .markdown-body')).toContainText('[图片：本地图片]');
      assert.deepEqual(markdownImageRequests, [], 'Untrusted model Markdown must not trigger external or authenticated local image requests');
      const answerTable = page.locator(".message-assistant .answer-table").first();
      await expect(answerTable).toContainText("共 1 条");
      await expect(answerTable.getByRole("cell", { name: "μg/m³", exact: true })).toBeVisible();
      await answerTable.getByRole("button", { name: "复制表格", exact: true }).click();
      await expect(answerTable.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
      const csvDownload = page.waitForEvent("download");
      await answerTable.getByRole("button", { name: "下载 CSV", exact: true }).click();
      const csv = await csvDownload;
      assert.equal(csv.suggestedFilename(), "知识对话表格.csv");
      assert.ok((await readFile((await csv.path())!, "utf8")).includes('"PM₂.₅","75","35","μg/m³"'));
      for (const selector of [".chat-conversation", ".messages-scroll", ".composer"]) {
        assert.equal(await page.locator(selector).evaluate(node => getComputedStyle(node).backgroundColor), "rgb(255, 255, 255)");
      }
      await expect(page.locator(".evidence-card").first()).toContainText("75");
      await expect(page.locator(".category-routing-summary")).toContainText("智能路由");
      await expect(page.locator(".category-routing-summary")).toContainText("监测资料");
      await expect(page.locator(".evidence-rail")).not.toContainText(
        "WATER_SCOPE_SENTINEL",
      );
      await page.locator(".evidence-card").first().click();
      dialog = page.getByRole("dialog", { name: "检索证据", exact: true });
      await expect(dialog.getByRole("button", { name: "文字摘录", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(dialog.locator(".evidence-full-text")).toContainText("75");
      await expect(dialog.getByTestId("evidence-preview-image")).toHaveCount(0);
      await dialog.getByRole("button", { name: "图片预览", exact: true }).click();
      await expect(dialog.getByTestId("evidence-preview-image")).toBeVisible();
      assert.ok(await dialog.getByTestId("evidence-preview-image").evaluate(image => image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0));
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await expect(page.locator(".evidence-card").first()).toBeFocused();
      await screenshot("chat-desktop");
      const completedCalls = chatCalls;
      await page
        .getByRole("textbox", { name: "向知识库提问", exact: true })
        .fill("请重新解释这项指标");
      await page.getByTestId("send-message").click();
      await expect(
        page.getByRole("button", { name: "停止生成", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "停止生成", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "停止生成", exact: true }),
      ).not.toBeVisible();
      await page.getByRole("button", { name: "检索", exact: true }).click();
      const beforeSearch = chatCalls;
      await page
        .getByRole("textbox", { name: "输入检索问题", exact: true })
        .fill("PM2.5 日平均");
      await page.getByTestId("send-message").click();
      await expect(page.locator(".retrieval-result-summary")).toContainText(
        "找到",
      );
      assert.equal(
        chatCalls,
        beforeSearch,
        "Retrieval-only mode must not generate a final answer",
      );
      assert.ok(embeddingCalls >= 3);
      assert.ok(completedCalls >= 2);
      assert.ok(routingCalls >= 2, "Chat and retrieval both run category routing");
      await screenshot("search-desktop");

      // The image viewer is exercised separately from provider retrieval: all
      // four file formats use UI-only preview DTOs and real browser PNG images.
      const imageBase64 = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 1000; canvas.height = 1400;
        const painter = canvas.getContext("2d")!;
        painter.fillStyle = "#fff"; painter.fillRect(0, 0, canvas.width, canvas.height);
        painter.fillStyle = "#222"; painter.font = "30px sans-serif";
        painter.fillText("环境空气质量标准 · 图片预览验证", 100, 115);
        painter.font = "24px sans-serif";
        painter.fillText("表1 环境空气污染物浓度限值", 100, 250);
        const rows = [["污染物", "日平均", "年平均", "单位"], ["PM2.5", "75", "35", "μg/m³"], ["SO₂", "150", "60", "μg/m³"]];
        painter.strokeStyle = "#b4b9bc";
        for (let row = 0; row <= 3; row++) { painter.beginPath(); painter.moveTo(100, 280 + row * 75); painter.lineTo(900, 280 + row * 75); painter.stroke(); }
        for (let column = 0; column <= 4; column++) { painter.beginPath(); painter.moveTo(100 + column * 200, 280); painter.lineTo(100 + column * 200, 505); painter.stroke(); }
        rows.forEach((row, index) => row.forEach((cell, column) => painter.fillText(cell, 112 + column * 200, 330 + index * 75)));
        painter.font = "20px sans-serif"; painter.fillText("周边原文保持可见，红色框表示来源片段范围。", 100, 580);
        return canvas.toDataURL("image/png").split(",")[1];
      });
      const previewRows = [["污染物", "日平均", "年平均", "单位"], ["PM2.5", "75", "35", "μg/m³"], ["SO₂", "150", "60", "μg/m³"]];
      const previewTableText = "表1 环境空气污染物浓度限值\n" + previewRows.map(row => row.join(" | ")).join("\n");
      const formats = ["pdf", "docx", "markdown", "text"] as const;
      const extensions = { pdf: "pdf", docx: "docx", markdown: "md", text: "txt" };
      const previewEvidence = formats.map(format => ({
        id: `preview-ui-${format}`, knowledgeBaseId: categorizedDocument.knowledgeBaseId, documentId: `preview-document-${format}`,
        filename: `来源图片-${format}.${extensions[format]}`, revision: "a".repeat(64), text: previewTableText,
        score: 0.03, scoreType: "rrf", methods: ["KEYWORD"], mode: format === "text" ? "CHUNK" : "TABLE",
        sectionPath: ["浓度限值"], ...(format === "pdf" ? { pageStart: 1, pageEnd: 1 } : {}), tableCaption: format === "text" ? undefined : "表1 环境空气污染物浓度限值",
      }));
      const previewNetwork: string[] = [];
      const previewRequest = (request: import("playwright").Request) => { if (request.url().includes("preview-external.invalid")) previewNetwork.push(request.url()); };
      page.on("request", previewRequest);
      const previewSearch = (route: Route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ query: "证据图片回归", results: previewEvidence, retrievalMode: "hybrid", degraded: false, warnings: [], elapsedMs: 1, scope: { documents: 4, knowledgeBases: 1 }, truncated: false }) });
      const previewRequests: string[] = [];
      let releasePdfLocation!: () => void;
      const pdfLocationGate = new Promise<void>(resolve => { releasePdfLocation = resolve; });
      const previewResponse = async (route: Route) => {
        const url = new URL(route.request().url());
        previewRequests.push(url.pathname + url.search);
        const format = /\/evidence\/preview-ui-(pdf|docx|markdown|text)\/preview/.exec(url.pathname)?.[1] as typeof formats[number] | undefined;
        if (!format) { await route.continue(); return; }
        if (url.pathname.endsWith("/pdf")) {
          if (url.searchParams.get("locate") === "true") await pdfLocationGate;
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ version: 1, page: 1, width: 1000, height: 1400, imageBase64,
            regions: url.searchParams.get("locate") === "false" ? [] : [{ kind: "table", text: previewTableText, box: [0.095, 0.17, 0.81, 0.2] }] }) });
          return;
        }
        const text = format === "text"
          ? Array.from({ length: 140 }, (_, index) => `监测记录 ${index + 1}：PM2.5 日平均浓度限值为 75 μg/m³，原文数值与单位完整保留。`).join("\n")
          : previewTableText;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({
          documentId: `preview-document-${format}`, revision: "a".repeat(64), filename: `来源图片-${format}.${extensions[format]}`,
          title: "环境空气监测资料", format, ...(format === "pdf" ? { pageStart: 1, pageEnd: 1, pageCount: 1 } : {}), sourceText: text, truncated: false,
          blocks: [
            { id: "preview-heading", kind: "heading", text: "环境空气监测资料", highlight: false },
            format === "text" ? { id: "preview-hit", kind: "paragraph", text, highlight: true }
              : { id: "preview-hit", kind: "table", text, rows: previewRows, headerRows: 1, caption: "表1 环境空气污染物浓度限值", highlight: true, ...(format === "pdf" ? { pageStart: 1, pageEnd: 1 } : {}) },
            { id: "preview-context", kind: "paragraph", text: "说明：原文周边上下文。![外部资源](https://preview-external.invalid/image.png) <script>fetch('https://preview-external.invalid/script')</script>", highlight: false },
          ],
        }) });
      };
      const callsBeforePreview = { chatCalls, routingCalls, embeddingCalls };
      try {
        await page.route("**/api/search", previewSearch);
        await page.route("**/api/evidence/preview-ui-*/preview**", previewResponse);
        await page.getByRole("textbox", { name: "输入检索问题", exact: true }).fill("证据图片回归");
        await page.getByTestId("send-message").click();
        await expect(page.locator(".evidence-card")).toHaveCount(4);
        for (const format of formats) {
          const requestsBeforeOpen = previewRequests.length;
          await page.locator(".evidence-card").filter({ hasText: `来源图片-${format}.${extensions[format]}` }).click();
          const imageDialog = page.getByRole("dialog", { name: "检索证据", exact: true });
          const image = imageDialog.getByTestId("evidence-preview-image");
          await expect(imageDialog.getByRole("button", { name: "文字摘录", exact: true })).toHaveAttribute("aria-pressed", "true");
          await expect(imageDialog.locator(".evidence-full-text")).toContainText("75");
          await expect(image).toHaveCount(0);
          assert.equal(previewRequests.length, requestsBeforeOpen, "Opening the default excerpt must not request any image metadata or source render");
          if (format === "pdf") await screenshot("evidence-default-text");
          await imageDialog.getByRole("button", { name: "图片预览", exact: true }).click();
          await expect(image).toBeVisible();
          await expect(image).toHaveAttribute("alt", /规范排版/);
          await expect(imageDialog.getByText("红色区域为命中范围", { exact: true })).toBeVisible();
          assert.equal(previewRequests.length, requestsBeforeOpen + 1, "Layout previews must need only the source text DTO, never original PDF rendering/OCR");
          await expect.poll(() => image.evaluate(element => element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0)).toBe(true);
          assert.match(await image.getAttribute("src") || "", /^blob:/, "Every format must show a real local PNG image");
          await expect(imageDialog.getByTestId("evidence-preview-highlight").first()).toBeAttached();
          await noOverflow();
          await screenshot(`evidence-image-${format}-desktop`);
          if (format === "pdf") {
            await expect(imageDialog.getByRole("button", { name: "规范排版预览", exact: true })).toHaveAttribute("aria-pressed", "true");
            const layoutImage = await image.getAttribute("src");
            await imageDialog.getByRole("button", { name: "原文件页面", exact: true }).click();
            await expect(image).toHaveAttribute("alt", /原文件/);
            await expect.poll(() => image.evaluate(element => element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0)).toBe(true);
            await expect(imageDialog.getByText("原文件页面已显示，正在补充命中位置标注…", { exact: true })).toBeVisible();
            const sourceImage = await image.getAttribute("src");
            assert.notEqual(sourceImage, layoutImage);
            await expect(imageDialog.getByTestId("evidence-preview-highlight")).toHaveCount(0);
            releasePdfLocation();
            const highlight = imageDialog.getByTestId("evidence-preview-highlight");
            await expect(highlight).toBeVisible();
            await expect.poll(() => imageDialog.locator(".evidence-preview-viewport").evaluate(element => element.scrollTop)).toBeGreaterThan(0);
            assert.equal(await image.getAttribute("src"), sourceImage, "Finishing OCR position lookup must preserve the already visible original image");
            const highlightColor = await highlight.evaluate(element => getComputedStyle(element).backgroundColor);
            assert.match(highlightColor, /225, 63, 58/, "Source highlights must use red");
            const requestsAfterSource = previewRequests.length;
            assert.ok(previewRequests.some(url => url.endsWith("/pdf?page=1&locate=false")));
            assert.ok(previewRequests.some(url => url.endsWith("/pdf?page=1&locate=true")));
            await imageDialog.getByRole("button", { name: "规范排版预览", exact: true }).click();
            await expect(image).toHaveAttribute("src", layoutImage!);
            await imageDialog.getByRole("button", { name: "原文件页面", exact: true }).click();
            await expect(image).toHaveAttribute("src", sourceImage!);
            await imageDialog.getByRole("button", { name: "文字摘录", exact: true }).click();
            await expect(imageDialog.locator(".evidence-full-text")).toContainText("75");
            await imageDialog.getByRole("button", { name: "图片预览", exact: true }).click();
            await expect(image).toHaveAttribute("src", sourceImage!);
            assert.equal(previewRequests.length, requestsAfterSource, "Switching preview sources/tabs must reuse bounded component-local images");
            await screenshot("evidence-image-pdf-original-red");
          }
          if (format === "text") {
            const firstImage = await image.getAttribute("src");
            await imageDialog.getByRole("button", { name: "下一页", exact: true }).click();
            await expect.poll(() => image.getAttribute("src")).not.toBe(firstImage);
            await expect.poll(() => image.evaluate(element => element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0)).toBe(true);
            await screenshot("evidence-image-text-page2");
          }
          if (format === "markdown") {
            await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
            await screenshot("evidence-image-dark");
            await page.setViewportSize({ width: 390, height: 844 });
            await noOverflow(); await screenshot("evidence-image-mobile-dark");
            await page.setViewportSize({ width: 1440, height: 1000 });
            await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
          }
          await page.keyboard.press("Escape");
          await expect(imageDialog).not.toBeVisible();
        }
        assert.deepEqual({ chatCalls, routingCalls, embeddingCalls }, callsBeforePreview, "Opening, rendering and paging evidence must call no provider");
        assert.deepEqual(previewNetwork, [], "Source Markdown/HTML must never load external resources while rendering images");
      } finally {
        releasePdfLocation();
        await page.unroute("**/api/search", previewSearch);
        await page.unroute("**/api/evidence/preview-ui-*/preview**", previewResponse);
        page.off("request", previewRequest);
      }

      // Reload an actual persisted conversation after its indexed revision is
      // retired. The current-source API must still reject it; the UI can only
      // paint the already saved excerpt, never substitute a newer source page.
      const historicalConversation = await storage!.collections.conversations.findOne({ ownerId, "messages.sources.0": { $exists: true } });
      assert.ok(historicalConversation);
      const historicalSource = historicalConversation.messages.flatMap(message => message.sources || [])[0];
      assert.ok(historicalSource);
      const historicalDocument = await storage!.collections.documents.findOne({ _id: historicalSource.documentId, ownerId });
      assert.ok(historicalDocument);
      const historyCallsBefore = { chatCalls, routingCalls, embeddingCalls };
      const historicalRequests: string[] = [];
      const historyRequest = (request: import("playwright").Request) => {
        if (request.url().includes(`/api/evidence/${encodeURIComponent(historicalSource.id)}/preview`)) historicalRequests.push(request.url());
      };
      page.on("request", historyRequest);
      await storage!.collections.documents.updateOne({ _id: historicalDocument._id, ownerId }, { $set: { revision: "0".repeat(64) } });
      try {
        await page.reload();
        await page.locator(".history-item").filter({ hasText: historicalConversation.title }).locator("button").first().click();
        await page.locator(".inline-sources button").filter({ hasText: historicalSource.filename }).first().click();
        const historicalDialog = page.getByRole("dialog", { name: "检索证据", exact: true });
        await expect(historicalDialog.locator(".evidence-full-text")).not.toBeEmpty();
        assert.equal(historicalRequests.length, 0, "Historical excerpts must also remain the default without generating images");
        await historicalDialog.getByRole("button", { name: "图片预览", exact: true }).click();
        const historicalImage = historicalDialog.getByTestId("evidence-preview-image");
        await expect(historicalImage).toBeVisible();
        await expect(historicalImage).toHaveAttribute("alt", /历史摘录预览/);
        await expect.poll(() => historicalImage.evaluate(element => element instanceof HTMLImageElement && element.complete && element.naturalWidth > 0)).toBe(true);
        await expect(historicalDialog.getByText("历史摘录预览", { exact: true })).toBeVisible();
        await expect(historicalDialog.getByRole("status")).toHaveText("原文件已移除或版本已更新，以下图片仅按此对话保存的文字摘录排版。");
        await expect(historicalDialog.getByRole("button", { name: "原文件不可用", exact: true })).toBeDisabled();
        await expect(historicalDialog.getByRole("link", { name: "打开原文件", exact: true })).toHaveCount(0);
        await expect(historicalDialog.getByRole("button", { name: "原文件页面", exact: true })).toHaveCount(0);
        await expect(historicalDialog.getByRole("button", { name: "重试图片预览", exact: true })).toHaveCount(0);
        await historicalDialog.getByRole("button", { name: "文字摘录", exact: true }).click();
        await historicalDialog.getByRole("button", { name: "图片预览", exact: true }).click();
        assert.equal(historicalRequests.length, 1, "A retired citation must not repeatedly request an unavailable original");
        await screenshot("evidence-historical-excerpt");
        await page.keyboard.press("Escape");
      } finally {
        await storage!.collections.documents.updateOne({ _id: historicalDocument._id, ownerId }, { $set: { revision: historicalDocument.revision } });
        page.off("request", historyRequest);
      }
      // Reopening a valid citation must clear the unavailable source state.
      await page.locator(".inline-sources button").filter({ hasText: historicalSource.filename }).first().click();
      dialog = page.getByRole("dialog", { name: "检索证据", exact: true });
      await dialog.getByRole("button", { name: "图片预览", exact: true }).click();
      await expect(dialog.getByTestId("evidence-preview-image")).toBeVisible();
      await expect(dialog.getByTestId("evidence-preview-image")).toHaveAttribute("alt", /规范排版/);
      await expect(dialog.getByRole("link", { name: "打开原文件", exact: true })).toBeVisible();
      await expect(dialog.getByText("历史摘录预览", { exact: true })).toHaveCount(0);
      await page.keyboard.press("Escape");
      assert.deepEqual({ chatCalls, routingCalls, embeddingCalls }, historyCallsBefore, "Historical preview fallback and current preview must not call any provider");

      await page.getByRole("button", { name: "切换深色主题", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      const readDarkTextContrast = () => page!.evaluate(() => {
        const channels = (value: string) => value.match(/[\d.]+/g)!.slice(0, 3).map(Number);
        const luminance = (value: number[]) => value.map(channel => {
          const s = channel / 255; return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
        }).reduce((sum, channel, index) => sum + channel * [.2126, .7152, .0722][index], 0);
        const selectors = [".navigation-item:not(.active)", ".history-item:not(.active) > button:first-child", ".history-item small", ".chat-header p", ".composer-model", ".sidebar-motto p", ".history-bottom p", ".account-button small"];
        return selectors.map(selector => {
          const element = document.querySelector(selector)!;
          const foreground = channels(getComputedStyle(element).color);
          let parent: Element | null = element;
          let background = [23, 32, 35];
          while (parent) {
            const color = getComputedStyle(parent).backgroundColor;
            if (!color.startsWith("rgba") && color !== "transparent") { background = channels(color); break; }
            parent = parent.parentElement;
          }
          const a = luminance(foreground), b = luminance(background);
          return { selector, ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) };
        });
      });
      await expect.poll(async () => Math.min(...(await readDarkTextContrast()).map(item => item.ratio))).toBeGreaterThanOrEqual(4.5);
      for (const { selector, ratio } of await readDarkTextContrast()) assert.ok(ratio >= 4.5, `${selector} dark text contrast ${ratio.toFixed(2)} must remain readable`);
      await screenshot("chat-dark-readable-text");
      await page.getByRole("button", { name: "切换浅色主题", exact: true }).click();

      await page.getByTestId("nav-access").click();
      const connection = page.getByRole("region", { name: "MCP 远程接入", exact: true });
      await expect(connection).toBeVisible();
      await expect(page.getByRole("region", { name: "知识开放连接", exact: true })).toContainText("把原文证据，交给每一个模型");
      const poster = page.getByRole("region", { name: "知识开放连接", exact: true });
      const connectionCore = poster.locator(".connection-core");
      assert.equal(await connectionCore.evaluate(element => getComputedStyle(element).animationName), "none");
      const restingPaths = await poster.locator(".connection-link path:first-child").evaluateAll(elements => elements.map(element => getComputedStyle(element).getPropertyValue("d")));
      await poster.hover();
      await expect.poll(() => connectionCore.evaluate(element => getComputedStyle(element).animationName)).toBe("access-core-float");
      await expect.poll(() => poster.locator(".connection-link-flow").first().evaluate(element => getComputedStyle(element).animationName)).toContain("access-link-flow");
      await expect.poll(() => poster.locator(".connection-link path:first-child").evaluateAll((elements, paths) => elements.every((element, index) => getComputedStyle(element).getPropertyValue("d") !== paths[index]), restingPaths)).toBe(true);
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(await connectionCore.evaluate(element => getComputedStyle(element).animationName), "none");
      for (const animation of await poster.locator(".connection-link path").evaluateAll(elements => elements.map(element => getComputedStyle(element).animationName))) assert.equal(animation, "none");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await page.locator(".access-page .page-header h1").hover();
      assert.equal(await connectionCore.evaluate(element => getComputedStyle(element).animationName), "none", "The poster returns to rest after pointer exit");
      const keyPanel = page.getByRole("region", { name: "访问密钥", exact: true });
      await expect(keyPanel.getByText("还没有访问密钥", { exact: true })).toBeVisible();
      const keyBounds = (await keyPanel.boundingBox())!;
      const connectionBounds = (await connection.boundingBox())!;
      assert.ok(keyBounds.y + keyBounds.height <= connectionBounds.y, "Create/manage keys before configuring MCP");
      assert.ok(keyBounds.height < 190, "The empty key panel should remain compact");
      await screenshot("access-empty-compact-desktop");
      await expect(connection).toContainText("Streamable HTTP");
      await expect(connection).toContainText("Authorization: Bearer <你的访问密钥>");
      await expect(page.getByText("Codex MCP", { exact: true })).toHaveCount(0);
      await expect(page.getByText("检索 API", { exact: true })).toHaveCount(0);
      await connection.getByRole("button", { name: "复制认证请求头模板", exact: true }).click();
      await expect(connection.getByRole("button", { name: "已复制", exact: true })).toBeVisible();
      await page.getByTestId("create-access-token").click();
      dialog = page.getByRole("dialog", { name: "创建访问密钥", exact: true });
      await dialog.getByLabel(/连接名称/).fill("企业知识检索");
      await dialog.locator(".scope-field-button").click();
      let nested = page.getByRole("dialog", {
        name: "限定密钥的检索范围",
        exact: true,
      });
      await expect(nested).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(nested).not.toBeVisible();
      await expect(dialog).toBeVisible();
      await expect(dialog.locator(".scope-field-button")).toBeFocused();
      await dialog.locator(".scope-field-button").click();
      nested = page.getByRole("dialog", {
        name: "限定密钥的检索范围",
        exact: true,
      });
      await nested.locator(".scope-base-row input").check();
      await nested
        .locator(".category-check")
        .filter({ hasText: "大气企业" })
        .locator("input")
        .check();
      await nested
        .getByRole("button", { name: "应用范围", exact: true })
        .click();
      await dialog
        .getByRole("button", { name: "创建密钥", exact: true })
        .click();
      dialog = page.getByRole("dialog", {
        name: "访问密钥已创建",
        exact: true,
      });
      await expect(dialog).toBeVisible();
      const token = await dialog.locator(".token-secret>code").innerText();
      assert.ok(token.startsWith("lf_"));
      await dialog
        .getByRole("button", { name: "复制密钥", exact: true })
        .click();
      await expect(
        dialog.getByRole("button", { name: "已复制", exact: true }),
      ).toBeVisible();
      await dialog
        .getByRole("button", { name: "我已保存", exact: true })
        .click();
      const mcpHeaders = { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-11-25" };
      const initialized = await page.request.post(`${application.url}/mcp`, {
        headers: mcpHeaders,
        data: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "UI integration fixture", version: "1.0" } } },
      });
      assert.equal(initialized.status(), 200);
      assert.equal((await initialized.json()).result.serverInfo.name, "LoreFerry");
      const external = await page.request.post(`${application.url}/mcp`, {
        headers: mcpHeaders,
        data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "PM2.5 日平均" } } },
      });
      assert.equal(external.status(), 200);
      const results = (await external.json()).result.structuredContent;
      assert.ok(results.results.some((item: { text: string }) => item.text.includes("75")));
      assert.ok(!JSON.stringify(results).includes("WATER_SCOPE_SENTINEL"));
      const cookieOnlyMcp = await page.request.post(`${application.url}/mcp`, {
        headers: { accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 3, method: "tools/list" },
      });
      assert.equal(cookieOnlyMcp.status(), 401, "An account cookie must not replace the required external key");
      assert.ok(!(await page.locator("body").innerText()).includes(token), "Full keys disappear from the UI after closing the creation dialog");
      assert.ok(!JSON.stringify(await (await page.request.get(`${application.url}/api/tokens`)).json()).includes(token));
      await page.getByTestId("create-access-token").click();
      dialog = page.getByRole("dialog", { name: "创建访问密钥", exact: true });
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await expect(page.getByTestId("create-access-token")).toBeFocused();
      await screenshot("access-desktop");
      await page.getByRole("button", { name: "撤销密钥企业知识检索", exact: true }).click();
      dialog = page.getByRole("dialog", { name: "撤销访问密钥", exact: true });
      await dialog.getByRole("button", { name: "确认撤销", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      const revoked = await page.request.post(`${application.url}/mcp`, { headers: mcpHeaders, data: { jsonrpc: "2.0", id: 4, method: "tools/list" } });
      assert.equal(revoked.status(), 401, "Revoking a key must block subsequent remote calls");
      await expect(page.getByText("还没有访问密钥", { exact: true })).toBeVisible();
      await page
        .getByRole("button", { name: "切换深色主题", exact: true })
        .click();
      await noOverflow();
      await screenshot("access-dark");
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow();
      await screenshot("access-mobile-dark");
      await page
        .locator(".mobile-navigation")
        .getByRole("button", { name: "知识库", exact: true })
        .click();
      await expect(
        page.getByRole("heading", { name: "我的知识库", exact: true }),
      ).toBeVisible();
      await noOverflow();
      await screenshot("knowledge-mobile-dark");
      await page
        .locator(".mobile-app-bar")
        .getByRole("button", { name: "切换主题", exact: true })
        .click();
      await screenshot("knowledge-mobile");
      await page
        .locator(".mobile-navigation")
        .getByRole("button", { name: "模型服务", exact: true })
        .click();
      await page
        .getByRole("button", { name: "编辑浏览器测试服务", exact: true })
        .click();
      dialog = page.getByRole("dialog", {
        name: "编辑模型服务商",
        exact: true,
      });
      await noOverflow();
      await screenshot("provider-dialog-mobile");
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await page
        .locator(".mobile-navigation")
        .getByRole("button", { name: "知识对话", exact: true })
        .click();
      await expect(
        page.getByRole("heading", { name: "知识对话", exact: true }),
      ).toBeVisible();
      await noOverflow();
      await screenshot("chat-mobile");
      const historyOpener = page.getByRole("button", { name: "打开对话记录", exact: true });
      await expect(historyOpener).toHaveAttribute("aria-expanded", "false");
      await historyOpener.click();
      const historyDrawer = page.getByRole("dialog", { name: "对话记录", exact: true });
      await expect(historyDrawer).toBeVisible();
      await expect(historyDrawer.getByRole("button", { name: "收起对话记录", exact: true })).toBeFocused();
      for (let index = 0; index < 8; index++) {
        await page.keyboard.press(index === 0 ? "Shift+Tab" : "Tab");
        assert.equal(await historyDrawer.evaluate(panel => panel.contains(document.activeElement)), true, "Keyboard focus stays inside the mobile history drawer");
      }
      await screenshot("chat-history-mobile");
      await page.keyboard.press("Escape");
      await expect(historyDrawer).not.toBeVisible();
      await expect(historyOpener).toBeFocused();
      await page.getByTestId("open-scope").click();
      dialog = page.getByRole("dialog", { name: "选择知识库", exact: true });
      await expect(dialog).toBeVisible();
      await noOverflow();
      await screenshot("knowledge-picker-mobile");
      await page.keyboard.press("Escape");
      await expect(dialog).not.toBeVisible();
      await expect(page.getByTestId("open-scope")).toBeFocused();

      await page
        .locator(".mobile-app-bar")
        .getByRole("button", { name: "账户信息", exact: true })
        .click();
      await expect(page.getByRole("heading", { name: "设置", exact: true })).toBeVisible();
      await expect(page.getByRole("dialog", { name: "我的账户", exact: true })).toHaveCount(0);
      await page.getByTestId("account-avatar-file").setInputFiles({ name: "profile.png", mimeType: "image/png", buffer: avatarFile });
      await expect(page.locator(".settings-avatar-trigger img")).toHaveAttribute("src", /^data:image\/png;base64,/);
      await page.getByRole("button", { name: "保存资料", exact: true }).click();
      await expect(page.getByText("个人资料已保存。", { exact: true })).toBeVisible();
      await expect(page.locator(".mobile-account-button img")).toBeVisible();
      await noOverflow(); await screenshot("account-profile-mobile");
      await page.getByRole("button", { name: "外观", exact: true }).click();
      await page.getByRole("button", { name: "晴空蓝", exact: true }).click();
      await expect(page.getByLabel("强调色代码", { exact: true })).toHaveValue("#2563eb");
      const blueAccent = await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--lf-accent").trim());
      assert.match(blueAccent, /^#[0-9a-f]{6}$/);
      assert.notEqual(blueAccent, "#19776a");
      await page.getByRole("button", { name: "保存外观", exact: true }).click();
      await expect(page.getByText("外观已保存，将随账户同步。", { exact: true })).toBeVisible();
      await noOverflow(); await screenshot("account-appearance-mobile");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await noOverflow(); await screenshot("account-appearance-desktop");
      await page.getByRole("button", { name: "深色", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await screenshot("account-appearance-dark");
      await page.getByRole("button", { name: "跟随系统", exact: true }).click();
      await page.emulateMedia({ colorScheme: "light" });
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await page.emulateMedia({ colorScheme: "dark" });
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await page.getByRole("button", { name: "浅色", exact: true }).click();
      await page.getByRole("button", { name: "保存外观", exact: true }).click();
      await expect(page.getByText("外观已保存，将随账户同步。", { exact: true })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: "设置", exact: true })).toBeVisible();
      await expect(page.locator(".sidebar-account .user-avatar img")).toBeVisible();
      await expect.poll(() => page!.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--lf-accent").trim())).toBe(blueAccent);
      await page.getByRole("button", { name: "返回", exact: true }).click();
      await expect(page.getByRole("heading", { name: "知识对话", exact: true })).toBeVisible();
      assert.equal(await page.locator(".chat-conversation").evaluate(node => getComputedStyle(node).backgroundColor), "rgb(255, 255, 255)");
      const activeNav = page.getByTestId("nav-chat");
      const expectedAccent = await page.evaluate(() => {
        const marker = document.createElement("span"); marker.style.color = "var(--lf-accent)"; document.body.append(marker);
        const color = getComputedStyle(marker).color; marker.remove(); return color;
      });
      await expect.poll(() => activeNav.evaluate(node => getComputedStyle(node).color)).toBe(expectedAccent);
      await screenshot("chat-blue-accent");
      await page.getByRole("button", { name: "切换深色主题", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
      await screenshot("chat-history-blue-dark");
      await page.getByRole("button", { name: "切换浅色主题", exact: true }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
      await page.locator(".sidebar-account").getByRole("button", { name: "账户信息", exact: true }).click();
      await page.getByRole("button", { name: "安全", exact: true }).click();
      await page.getByLabel("当前密码", { exact: false }).fill(password);
      await page.getByLabel(/^新密码/).fill("browser-new-password");
      await page.getByLabel("确认新密码", { exact: false }).fill("browser-new-password");
      await page.getByRole("button", { name: "更新密码", exact: true }).click();
      await expect(page.getByText("密码已更新，其他设备的登录已失效。", { exact: true })).toBeVisible();
      password = "browser-new-password";
      await expect(page.getByLabel("当前密码", { exact: false })).toHaveValue("");
      await noOverflow(); await screenshot("account-security-desktop");
      await page.setViewportSize({ width: 390, height: 844 });
      await noOverflow(); await screenshot("account-security-mobile");
      await page.getByRole("button", { name: "退出登录", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "欢迎回来", exact: true }),
      ).toBeVisible();
      await screenshot("login-mobile");
      await noOverflow();
      await page.getByTestId("auth-email").fill(email);
      await page.getByTestId("auth-password").fill(password);
      await page.getByTestId("auth-submit").click();
      await expect(page.locator(".mobile-navigation")).toBeVisible();
      assert.deepEqual(
        pageErrors,
        [],
        "Browser must not emit runtime exceptions",
      );
      await writeFile(
        path.join(screenshotDir, "ui-summary.json"),
        JSON.stringify(
          {
            scenarios: [
              "centered login",
              "ordinary HTTP origin without crypto.randomUUID",
              "register and relogin",
              "single-device login displaces an idle independent browser and rejects its cookie",
              "displaced-login notice persists, stale logout is harmless, network resume revalidates",
              "forced logout bypasses unfinished upload guard and unmounts dialogs",
              "provider create and model typing",
              "keyboard and portal model selects",
              "chat/embedding connection tests",
              "knowledge create",
              "category rename",
              "upload two files",
              "file reclassification",
              "bulk file selection across pages and search reset",
              "bulk deletion cleanup, cancellation, progress and failed-only retry",
              "authenticated preview",
              "category prefilter",
              "SSE chat and source evidence",
              "collapsible history preserves drafts and survives reload",
              "capsule chat/search mode selection",
              "mobile history focus containment and Escape restoration",
              "stop generation",
              "retrieval without chat LLM",
              "scoped token API",
              "nested dialogs Escape and focus restoration",
              "one-time token copy",
              "dark theme",
              "account profile/avatar persistence and password rotation",
              "accent variants and system appearance persistence",
              "white chat reading surfaces and Plus-style tables with CSV",
              "390px responsive overflow",
            ],
            pageErrors,
            embeddingCalls,
            chatCalls,
            routingCalls,
            productionUntouched: true,
          },
          null,
          2,
        ),
      );
    } catch (error) {
      if (page) await screenshot("failure").catch(() => {});
      await writeFile(path.join(screenshotDir, "ui-failure-runtime.json"), JSON.stringify({
        url: page?.url(), pageErrors,
      }, null, 2)).catch(() => {});
      throw error;
    } finally {
      const cleanupErrors: unknown[] = [];
      const cleanup = async (action: () => Promise<unknown>) => {
        try {
          await action();
        } catch (error) {
          cleanupErrors.push(error);
        }
      };
      await cleanup(async () => browser?.close());
      await cleanup(async () => instance?.engine.shutdown());
      if (storage && config) {
        const documents = await storage.collections.documents
          .find({ ownerId })
          .toArray()
          .catch(() => []);
        for (const document of documents)
          await cleanup(async () => {
            assert.equal(document.ownerId, ownerId);
            const response = await fetch(
              `${config!.parserUrl}/vectors/delete`,
              {
                dispatcher,
                method: "POST",
                headers: {
                  authorization: `Bearer ${config!.internalToken}`,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ ownerId, documentId: document._id }),
              },
            );
            assert.equal(response.status, 200);
            await response.body?.cancel();
          });
        for (const name of [
          `${testDatabase}_documents`,
          `${testDatabase}_chunks`,
        ])
          await cleanup(async () => {
            assert.ok(name.startsWith(`loreferry_test_ui_${suffix}_`));
            const response = await fetch(
              `${config!.meiliUrl}/indexes/${name}`,
              {
                dispatcher,
                method: "DELETE",
                headers: { authorization: `Bearer ${config!.meiliKey}` },
              },
            );
            if (response.status === 404) {
              await response.body?.cancel();
              return;
            }
            assert.equal(response.status, 202);
            const { taskUid } = (await response.json()) as { taskUid: number };
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              const task = await fetch(`${config!.meiliUrl}/tasks/${taskUid}`, {
                dispatcher,
                headers: { authorization: `Bearer ${config!.meiliKey}` },
              });
              const state = (await task.json()) as { status: string };
              if (state.status === "succeeded") return;
              assert.notEqual(state.status, "failed");
              await new Promise((resolve) => setTimeout(resolve, 50));
            }
            assert.fail("UI test index cleanup timed out");
          });
        await cleanup(async () => {
          if (ownerId)
            deletedVectorSpaces = await cleanupTestVectorSpaces(
              [ownerId],
              config!,
            );
        });
        await cleanup(async () => {
          assert.equal(storage!.database.databaseName, testDatabase);
          await storage!.database.dropDatabase();
        });
        await cleanup(() => storage!.mongo.close());
      }
      await cleanup(async () => {
        assert.equal(testData, path.resolve(`data/test-ui-${suffix}`));
        await rm(testData, { recursive: true, force: true });
      });
      await cleanup(() => dispatcher.destroy());
      for (const { server, sockets, port, host } of servers.reverse())
        await cleanup(async () => {
          const closed = once(server, "close");
          server.close();
          for (const socket of sockets) socket.destroy();
          await closed;
          const probe = createTCPServer();
          probe.listen(port, host);
          await once(probe, "listening");
          await new Promise<void>((resolve) => probe.close(() => resolve()));
          releasedPorts.push(port);
        });
      for (const [key, value] of Object.entries(previous))
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      await writeFile(
        path.join(screenshotDir, "ui-cleanup.json"),
        JSON.stringify(
          {
            isolatedDatabase: testDatabase,
            dropped: true,
            isolatedFilesRemoved: true,
            deletedVectorOwner: ownerId || null,
            deletedVectorSpaces,
            releasedPorts,
            cleanupErrors: cleanupErrors.map((error) =>
              error instanceof Error ? error.message : String(error),
            ),
          },
          null,
          2,
        ),
      );
      if (cleanupErrors.length)
        throw new AggregateError(
          cleanupErrors,
          "UI test resources could not all be cleaned",
        );
    }
  },
);
