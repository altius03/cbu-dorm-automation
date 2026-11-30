// Browser E2E: real service app and CredentialStore, stub school portal, desktop + mobile emulation,
// plus the Chrome extension popup loaded as a real unpacked extension (target "extension-popup").
// Setup once: npx playwright install chromium webkit. Run: npm run test:e2e [-- device-filter]
// Needs network for the Pretendard CDN font check.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, devices, webkit } from "playwright";

import { createApplication } from "./server.mjs";
import { CredentialStore } from "./store.mjs";
import { PortalError } from "./portal.mjs";

const directory = mkdtempSync(join(tmpdir(), "overnight-e2e-"));
const shots = mkdtempSync(join(tmpdir(), "overnight-e2e-shots-"));
const store = new CredentialStore(directory);
store.holidays = async () => [{ date: "2026-12-25", name: "기독탄신일" }, { date: "2027-01-01", name: "1월1일" }];

// Fixed Korea date so calendar expectations are stable: 2026-12-01 (Tue), 12-05~06 already applied.
const today = new Date("2026-12-01T03:00:00Z");
const iso = compact => `${compact.slice(0, 4)}-${compact.slice(4, 6)}-${compact.slice(6, 8)}`;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const schools = new Map();

// Accounts: "slow*" 2.5s per period (cancel test), "unk*" second period comes back unknown; password "wrong" fails login.
function portalFactory({ studentId, password }) {
  if (!schools.has(studentId)) schools.set(studentId, [{ start: "2026-12-05", end: "2026-12-06", active: true }]);
  const apps = schools.get(studentId);
  return {
    async login() {
      if (password === "wrong") throw new PortalError("학교 포탈 로그인에 실패했어요. 학번과 비밀번호를 확인해 주세요.");
    },
    async applications() { return apps.map(item => ({ ...item })); },
    async apply() { return { status: "available", message: "fixture" }; },
    async applyMany(periods, { onProgress, shouldStop }) {
      const results = periods.map(period => ({ ...period, status: "not_attempted" }));
      let cancelled = false;
      for (const [index, period] of periods.entries()) {
        if (await shouldStop()) { cancelled = true; break; }
        await sleep(studentId.startsWith("slow") ? 2500 : 900);
        if (apps.some(item => item.start <= iso(period.end) && iso(period.date) <= item.end)) results[index].status = "exists";
        else {
          apps.push({ start: iso(period.date), end: iso(period.end), active: true });
          results[index].status = studentId.startsWith("unk") && index === 1 ? "unknown" : "saved";
        }
        await onProgress({ results: results.map(item => ({ ...item })), message: "fixture-progress" });
      }
      const summary = Object.fromEntries(["saved", "exists", "overlap", "unknown", "not_attempted"].map(status => [status, results.filter(item => item.status === status).length]));
      const partial = summary.unknown > 0 || summary.not_attempted > 0;
      return { status: cancelled ? "cancelled" : partial ? "partial" : "batch", summary, results, message: "fixture-done" };
    },
  };
}

// store.create() stamps sessions with the real clock, so session checks must use it too while the calendar date stays fixed.
const find = store.find.bind(store);
const claim = store.claim.bind(store);
store.find = token => find(token);
store.claim = token => claim(token);
// Random client address keeps per-IP login rate limits from throttling the many logins in one run.
const app = createApplication({ store, portalFactory, publicRegistration: true, now: () => today, logger: () => {}, clientAddress: () => randomUUID() });
const server = createServer(app.handler).listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://localhost:${server.address().port}/`;

const only = process.argv[2];
const targets = [
  { name: "desktop-chrome", type: chromium, options: { viewport: { width: 1280, height: 800 } } },
  { name: "iphone13-safari", type: webkit, options: devices["iPhone 13"] },
  { name: "galaxy-s9-chrome", type: chromium, options: devices["Galaxy S9+"] },
  { name: "ipad-safari", type: webkit, options: devices["iPad (gen 7)"] },
].filter(target => !only || target.name.includes(only));

const results = [];
let run = 0;

for (const target of targets) {
  const browser = await target.type.launch();
  const touch = Boolean(target.options.hasTouch);
  const phone = target.options.viewport.width <= 760;
  const tag = target.name.replace(/[^a-z0-9]/g, "").slice(0, 10);

  async function scenario(name, fn) {
    const context = await browser.newContext({ ...target.options, locale: "ko-KR", timezoneId: "Asia/Seoul" });
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push("pageerror: " + error.message));
    // 401/403/409/502 are expected API answers in the error scenarios.
    page.on("console", message => { if (message.type() === "error" && !/status of (401|403|409|502)/.test(message.text())) errors.push("console: " + message.text()); });
    try {
      await fn(page, context);
      assert.deepEqual(errors, []);
      results.push({ device: target.name, name, ok: true });
    } catch (error) {
      const file = join(shots, `${target.name}-${name.replace(/\W+/g, "_")}.png`);
      await page.screenshot({ path: file, fullPage: true }).catch(() => {});
      results.push({ device: target.name, name, ok: false, error: `${String(error.message).split("\n").slice(0, 3).join(" / ")} (${file})` });
    }
    await context.close();
  }

  const press = locator => touch ? locator.tap() : locator.click();
  const user = prefix => `${prefix}${tag}${++run}`;
  const choice = (page, selector) => page.locator("label", { has: page.locator(selector) }).first();
  const text = async (page, selector) => (await page.locator(selector).textContent())?.trim() || "";
  const dialogOpen = page => page.locator("#service-dialog").evaluate(dialog => dialog.open);
  const menuOpen = page => page.locator(".account-menu").evaluate(menu => menu.open);
  const waitClosed = page => page.waitForFunction(() => !document.querySelector("#service-dialog").open);
  const waitDialog = (page, title, timeout = 15_000) => page.waitForFunction(source => {
    return document.querySelector("#service-dialog").open && new RegExp(source).test(document.querySelector("#dialog-title").textContent);
  }, title.source, { timeout });
  async function noOverflow(page) {
    const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }));
    assert.ok(scroll <= client, `horizontal overflow ${scroll} > ${client}`);
  }
  async function loginOk(page, prefix = "user") {
    await page.goto(base);
    await page.waitForSelector("#login-section:not([hidden])");
    await page.fill("#student-id", user(prefix));
    await page.fill("#password", "pw");
    await press(page.locator("#login-form button[type=submit]"));
    await page.waitForSelector("#app-section:not([hidden])");
    await page.waitForFunction(() => document.querySelector("#submit-selection").textContent.includes("날짜를 선택해 주세요"));
  }
  async function applyMonthOfWeekends(page) {
    await press(choice(page, "input[value=weekends]"));
    await press(choice(page, "input[name=range][value='31']"));
    await press(page.locator("#submit-selection"));
    await waitDialog(page, /이 날짜로 신청할까요/);
    await press(page.locator("#dialog-confirm"));
  }

  await scenario("login screen: font, theme toggle, password eye, instagram link", async page => {
    await page.goto(base);
    await page.waitForSelector("#login-section:not([hidden])");
    await noOverflow(page);
    await page.evaluate(() => document.fonts.ready);
    assert.ok(await page.evaluate(() => [...document.fonts].some(font => font.family.includes("Pretendard") && font.status === "loaded")), "Pretendard not loaded");
    const before = await page.evaluate(() => document.documentElement.dataset.theme);
    await press(page.locator("#login-section [data-theme-toggle]"));
    const after = await page.evaluate(() => document.documentElement.dataset.theme);
    assert.notEqual(after, before);
    await page.reload();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), after, "theme not persisted");
    assert.equal(await page.evaluate(() => document.querySelector('meta[name="theme-color"]').content), after === "dark" ? "#101013" : "#f2f4f6");
    await page.fill("#password", "secret");
    await press(page.locator("#password-toggle"));
    assert.equal(await page.getAttribute("#password", "type"), "text");
    assert.equal(await page.getAttribute("#password-toggle", "aria-label"), "비밀번호 숨기기");
    await press(page.locator("#password-toggle"));
    assert.equal(await page.getAttribute("#password", "type"), "password");
    const link = page.locator("#login-section .club-link");
    assert.equal(await link.getAttribute("target"), "_blank");
    assert.match(await link.getAttribute("href"), /instagram\.com\/tukorea_cbu/);
  });

  await scenario("login: empty form blocked, wrong password dialog and copy code", async (page, context) => {
    await page.goto(base);
    await page.waitForSelector("#login-section:not([hidden])");
    let loginRequests = 0;
    page.on("request", request => { if (request.url().endsWith("/api/login")) loginRequests++; });
    await press(page.locator("#login-form button[type=submit]"));
    await page.waitForTimeout(300);
    assert.equal(loginRequests, 0, "empty form sent a request");
    if (target.type === chromium) await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.fill("#student-id", user("user"));
    await page.fill("#password", "wrong");
    await press(page.locator("#login-form button[type=submit]"));
    await waitDialog(page, /로그인하지 못했어요/);
    assert.match(await text(page, "#dialog-message"), /학교 포탈 로그인에 실패했어요/);
    assert.ok(await page.locator("#dialog-support").isVisible(), "support code hidden");
    await press(page.locator("#dialog-copy"));
    await page.waitForFunction(() => /복사됨|복사 실패/.test(document.querySelector("#dialog-copy").textContent));
    await press(page.locator("#dialog-confirm"));
    await waitClosed(page);
    assert.ok(await page.locator("#login-section").isVisible());
    await page.waitForFunction(() => !document.querySelector("#login-form button[type=submit]").disabled, null, { timeout: 3000 });
  });

  await scenario("dashboard: month navigation, existing applications, holidays, refresh", async page => {
    await loginOk(page);
    await noOverflow(page);
    assert.equal(await text(page, "#month-title"), "2026년 12월");
    assert.ok(await page.locator("#prev-month").isDisabled(), "prev enabled on current month");
    await press(page.locator("#next-month"));
    assert.equal(await text(page, "#month-title"), "2027년 1월");
    assert.ok(await page.locator('[data-date="2027-01-01"]').evaluate(day => day.classList.contains("is-holiday")));
    await press(page.locator("#prev-month"));
    assert.equal(await text(page, "#month-title"), "2026년 12월");
    await press(page.locator("#next-month"));
    await press(page.locator("#today-month"));
    assert.equal(await text(page, "#month-title"), "2026년 12월");
    assert.ok(await page.locator('[data-date="2026-12-05"]').evaluate(day => day.classList.contains("has-application") && day.disabled));
    assert.ok(await page.locator('[data-date="2026-12-25"]').evaluate(day => day.classList.contains("is-holiday")));
    assert.match(await text(page, "#holiday-meta"), /25일 기독탄신일/);
    await press(page.locator("#app-section [data-theme-toggle]"));
    await press(page.locator("#refresh-data"));
    await page.waitForFunction(() => !document.querySelector("#refresh-data").disabled);
    await noOverflow(page);
  });

  await scenario("auto mode: every pattern, weekday chips, ranges, summary", async page => {
    await loginOk(page);
    const summary = () => text(page, "#selection-summary");
    await press(choice(page, "input[value=weekends]"));
    assert.match(await summary(), /반복 기간을 선택해 주세요/);
    assert.ok(await page.locator("#submit-selection").isDisabled());
    await press(choice(page, "input[name=range][value='14']"));
    assert.match(await summary(), /12월 4일~12월 13일 중 4일 선택/);
    assert.match(await text(page, "#submit-selection"), /선택한 4일 신청하기/);
    await press(choice(page, "input[name=range][value='7']"));
    assert.match(await summary(), /12월 4일 1일 선택/);
    await press(choice(page, "input[name=range][value='31']"));
    assert.match(await summary(), /중 \d+일 선택/);
    await press(choice(page, "input[value=weekends]"));
    await press(choice(page, "input[value=daily]"));
    await press(choice(page, "input[name=range][value='7']"));
    assert.match(await summary(), /12월 1일~12월 7일 중 5일 선택/);
    await press(choice(page, "input[value=daily]"));
    await press(choice(page, "input[value=weekdays]"));
    assert.match(await summary(), /중 5일 선택/);
    await press(choice(page, "input[value=weekdays]"));
    await press(choice(page, "input[value=custom]"));
    assert.ok(await page.locator("#custom-weekdays").isVisible());
    assert.match(await summary(), /요일을 선택해 주세요/);
    await press(page.locator("#custom-weekdays label", { has: page.locator("input[value='3']") }));
    assert.match(await summary(), /12월 2일 1일 선택/);
    await press(choice(page, "input[value=custom]"));
    await press(choice(page, "input[value=holidays]"));
    assert.ok(await page.locator("#range-section").isHidden(), "range shown for holidays only");
    await press(choice(page, "input[value=holidays]"));
    assert.match(await summary(), /아직 선택한 날짜가 없어요/);
    await noOverflow(page);
  });

  await scenario("manual mode: select, deselect, blocked days", async page => {
    await loginOk(page);
    await press(choice(page, "#mode-manual"));
    assert.ok(await page.locator("#auto-controls").isHidden() && await page.locator("#manual-controls").isVisible());
    assert.match(await text(page, "#selection-summary"), /달력에서 날짜를 선택해 주세요/);
    for (const day of ["2026-12-08", "2026-12-09", "2026-12-15"]) await press(page.locator(`[data-date="${day}"]`));
    assert.match(await text(page, "#selection-summary"), /12월 8일~12월 15일 중 3일 선택/);
    assert.equal(await page.locator('[data-date="2026-12-08"]').getAttribute("aria-pressed"), "true");
    await press(page.locator('[data-date="2026-12-15"]'));
    assert.match(await text(page, "#selection-summary"), /2일 선택/);
    assert.ok(await page.locator('[data-date="2026-12-05"]').isDisabled(), "applied day clickable");
    await press(page.locator("#next-month"));
    assert.ok(await page.locator('[data-date="2027-01-15"]').isDisabled(), "day beyond 31 days clickable");
    await press(page.locator("#prev-month"));
    await press(choice(page, "#mode-auto"));
    assert.ok(await page.locator("#auto-controls").isVisible());
  });

  await scenario("apply: preview cancel, confirm, progress, success, calendar marks", async page => {
    await loginOk(page);
    await press(choice(page, "input[value=weekends]"));
    await press(choice(page, "input[name=range][value='31']"));
    await press(page.locator("#submit-selection"));
    await waitDialog(page, /이 날짜로 신청할까요/);
    assert.match(await text(page, "#dialog-message"), /총 \d+일/);
    await press(page.locator("#dialog-cancel"));
    await waitClosed(page);
    await press(page.locator("#submit-selection"));
    await waitDialog(page, /이 날짜로 신청할까요/);
    await press(page.locator("#dialog-confirm"));
    await page.waitForFunction(() => /신청 중/.test(document.querySelector("#submit-selection").textContent), null, { timeout: 3000 });
    await waitDialog(page, /외박신청을 처리하고 있어요/, 6000);
    await page.keyboard.press("Escape");
    assert.ok(await dialogOpen(page), "progress dialog closed by Escape");
    await waitDialog(page, /외박 신청이 완료됐어요/, 20_000);
    await press(page.locator("#dialog-confirm"));
    await waitClosed(page);
    await page.waitForFunction(() => document.querySelector('[data-date="2026-12-04"]')?.classList.contains("status-saved"));
    assert.ok(await page.locator('[data-result="saved"]').isVisible(), "saved legend hidden");
  });

  await scenario("cancel: stop remaining applications mid-run", async page => {
    await loginOk(page, "slow");
    await applyMonthOfWeekends(page);
    await waitDialog(page, /외박신청을 처리하고 있어요/, 6000);
    await page.waitForSelector("#cancel-job:not([hidden])", { timeout: 20_000 });
    // The progress dialog is modal; a real user cancels after it is dismissed by the app or via the bottom bar.
    await page.evaluate(() => document.querySelector("#service-dialog").close());
    await press(page.locator("#cancel-job"));
    await waitDialog(page, /신청 결과를 확인해 주세요/, 30_000);
    assert.match(await text(page, "#dialog-message"), /신청하지 못한 날/);
  });

  await scenario("unknown result: reconcile from dialog and header button", async page => {
    await loginOk(page, "unk");
    await applyMonthOfWeekends(page);
    await waitDialog(page, /신청 결과를 확인해 주세요/, 20_000);
    assert.match(await text(page, "#dialog-message"), /확인이 필요한 날/);
    assert.equal(await text(page, "#dialog-confirm"), "결과 다시 확인");
    await press(page.locator("#dialog-cancel"));
    await waitClosed(page);
    assert.ok(await page.locator("#reconcile-job").isVisible(), "header reconcile hidden");
    await press(page.locator("#reconcile-job"));
    await waitDialog(page, /외박 신청이 완료됐어요|신청 결과를 확인해 주세요/, 20_000);
    await press(page.locator("#dialog-confirm"));
    await waitClosed(page);
    await page.waitForFunction(() => document.querySelector("#reconcile-job").hidden, null, { timeout: 5000 });
  });

  await scenario("more menu: closes on outside tap, logout", async page => {
    await loginOk(page);
    await press(page.locator(".account-menu summary"));
    assert.ok(await page.locator(".account-popover").isVisible());
    await press(page.locator("#month-title"));
    assert.equal(await menuOpen(page), false, "menu stayed open after outside tap");
    await press(page.locator(".account-menu summary"));
    await press(page.locator("#logout"));
    await page.waitForSelector("#login-section:not([hidden])");
    assert.match(await text(page, "#login-status"), /로그아웃했어요/);
    assert.equal(await menuOpen(page), false);
  });

  await scenario("delete account: danger dialog cancel then confirm", async page => {
    await loginOk(page);
    await press(page.locator(".account-menu summary"));
    await press(page.locator("#delete-account"));
    await waitDialog(page, /서비스 기록을 삭제할까요/);
    assert.equal(await menuOpen(page), false, "menu stayed open behind dialog");
    if (phone) {
      const box = await page.locator("#service-dialog").boundingBox();
      const viewport = page.viewportSize();
      assert.ok(Math.abs(box.y + box.height - viewport.height) < 2 && box.width >= viewport.width - 1, `not a bottom sheet: ${JSON.stringify(box)}`);
    }
    await press(page.locator("#dialog-cancel"));
    await waitClosed(page);
    assert.ok(await page.locator("#app-section").isVisible());
    await press(page.locator(".account-menu summary"));
    await press(page.locator("#delete-account"));
    await waitDialog(page, /서비스 기록을 삭제할까요/);
    await press(page.locator("#dialog-confirm"));
    await page.waitForSelector("#login-section:not([hidden])");
    assert.match(await text(page, "#login-status"), /저장 정보를 삭제했어요/);
  });

  if (phone) await scenario("phone: sticky CTA, panel order, nothing hidden under CTA", async page => {
    await loginOk(page);
    const viewport = page.viewportSize();
    const bar = await page.locator(".submit-bar").boundingBox();
    assert.ok(Math.abs(bar.y + bar.height - viewport.height) < 2, `CTA not at bottom: ${JSON.stringify(bar)}`);
    const [control, calendar] = await page.evaluate(() => [".control-panel", ".calendar-panel"].map(selector => document.querySelector(selector).getBoundingClientRect().top));
    assert.ok(control < calendar, "control panel should come first on phones");
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(300);
    const last = await page.locator(".club-panel").boundingBox();
    const barNow = await page.locator(".submit-bar").boundingBox();
    assert.ok(last.y + last.height <= barNow.y + 30, "CTA covers the last content");
    await noOverflow(page);
  });

  await browser.close();
}

// Extension popup: real unpacked extension in Chromium. No school tab here, so it stops at the tab guard.
if (!only || "extension-popup".includes(only)) {
  const extension = resolve(import.meta.dirname, "../extension");
  // Unpacked extension ID = first 32 hex chars of sha256(path), mapped 0-f to a-p.
  const id = [...createHash("sha256").update(extension).digest("hex").slice(0, 32)].map(c => String.fromCharCode(97 + parseInt(c, 16))).join("");
  const profile = mkdtempSync(join(tmpdir(), "overnight-e2e-ext-"));
  const context = await chromium.launchPersistentContext(profile, { channel: "chromium", args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  for (const scheme of ["light", "dark"]) {
    const name = `${scheme}: font, mascot, validation, tab guard`;
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    try {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 360, height: 560 });
      await page.goto(`chrome-extension://${id}/popup.html`);
      await page.evaluate(() => document.fonts.ready);
      assert.ok(await page.evaluate(() => document.fonts.check('16px "Pretendard Variable"', "외박") && getComputedStyle(document.body).fontFamily.includes("Pretendard")), "Pretendard not applied");
      assert.ok(await page.evaluate(() => document.querySelector(".club-mark").naturalWidth > 0), "mascot missing");
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "horizontal overflow");
      const status = async () => (await page.locator("#status").textContent()).trim();
      await page.click("#submit");
      assert.equal(await status(), "날짜를 선택해 주세요.");
      await page.fill("#start", "2020-01-01");
      await page.click("#check");
      assert.match(await status(), /지난 날짜는 신청할 수 없어요/);
      assert.equal(await page.getAttribute("#status", "data-kind"), "error");
      const day = offset => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      await page.fill("#start", day(1));
      await page.fill("#end", day(10));
      await page.click("#check");
      assert.match(await status(), /7박 8일/);
      await page.fill("#end", day(2));
      await page.click("#submit");
      await page.waitForFunction(() => /탭을 연 뒤/.test(document.querySelector("#status").textContent), null, { timeout: 5000 });
      assert.ok(!(await page.locator("#submit").isDisabled()) && !(await page.locator("#check").isDisabled()), "buttons stuck disabled");
      assert.deepEqual(errors, []);
      results.push({ device: "extension-popup", name, ok: true });
    } catch (error) {
      const file = join(shots, `extension-popup-${scheme}.png`);
      await page.screenshot({ path: file, fullPage: true }).catch(() => {});
      results.push({ device: "extension-popup", name, ok: false, error: `${String(error.message).split("\n").slice(0, 3).join(" / ")} (${file})` });
    }
    await page.close();
  }
  await context.close();
  rmSync(profile, { recursive: true, force: true });
}

server.close();
store.close?.();
rmSync(directory, { recursive: true, force: true });

const failed = results.filter(result => !result.ok);
for (const result of results) console.log(`${result.ok ? "PASS" : "FAIL"} [${result.device}] ${result.name}${result.ok ? "" : "\n     -> " + result.error}`);
if (!failed.length) rmSync(shots, { recursive: true, force: true });
assert.ok(results.length > 0, "no E2E target matched");
assert.equal(failed.length, 0, `${failed.length}/${results.length} E2E scenarios failed`);
console.log(`E2E checks passed: ${results.length} scenarios across ${[...new Set(results.map(result => result.device))].join(", ")}`);
