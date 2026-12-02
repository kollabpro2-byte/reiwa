import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

/**
 * `web/public/boot-guard.js` is the first script of the document: it reports a
 * cabinet that never boots and puts a retry card over the white screen. These
 * tests run the real file against a minimal browser stand-in.
 */

const GUARD_SOURCE = readFileSync(new URL("../../web/public/boot-guard.js", import.meta.url), "utf8");
const INDEX_SOURCE = readFileSync(new URL("../../web/index.html", import.meta.url), "utf8");
const MAIN_SOURCE = readFileSync(new URL("../../web/src/main.tsx", import.meta.url), "utf8");

type Listener = (event: Record<string, unknown>) => void;

interface FakeNode {
  tagName: string;
  children: FakeNode[];
  text: string;
  parentNode: FakeNode | null;
  style: { cssText: string };
  attrs: Record<string, string>;
  handlers: Record<string, () => void>;
  setAttribute(name: string, value: string): void;
  appendChild(child: FakeNode): FakeNode;
  removeChild(child: FakeNode): FakeNode;
  addEventListener(type: string, fn: () => void): void;
}

function node(tagName: string): FakeNode {
  const self: FakeNode = {
    tagName,
    children: [],
    text: "",
    parentNode: null,
    style: { cssText: "" },
    attrs: {},
    handlers: {},
    setAttribute(name, value) {
      self.attrs[name] = value;
    },
    appendChild(child) {
      if (child.tagName === "#text") self.text += child.text;
      child.parentNode = self;
      self.children.push(child);
      return child;
    },
    removeChild(child) {
      self.children = self.children.filter((c) => c !== child);
      child.parentNode = null;
      return child;
    },
    addEventListener(type, fn) {
      self.handlers[type] = fn;
    },
  };
  return self;
}

function harness(
  options: { hash?: string; search?: string; pathname?: string; sendBeacon?: boolean; navAge?: number } = {},
) {
  let now = 1_000_000;
  // The navigation began `navAge` ms before this script ran.
  const navStart = now - (options.navAge ?? 30);
  const posts: Array<Record<string, unknown>> = [];
  const pending: Array<Promise<void>> = [];
  const windowListeners = new Map<string, Listener[]>();
  const body = node("BODY");
  const replaced: string[] = [];
  let tick: (() => void) | null = null;
  let cleared = false;

  class FakeDate {
    getTime(): number {
      return now;
    }
  }

  const document = {
    readyState: "loading",
    body,
    scripts: [{ src: "https://my.example/boot-guard.js" }, { src: "https://my.example/assets/index-A.js?x=1" }],
    createElement: (tag: string) => node(tag.toUpperCase()),
    createTextNode: (text: string) => ({ ...node("#text"), text }),
    addEventListener: () => undefined,
  };
  const navigator: Record<string, unknown> = {
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/18.7.5",
    onLine: true,
  };
  if (options.sendBeacon !== false) {
    navigator["sendBeacon"] = (_url: string, blob: Blob) => {
      pending.push(
        blob.text().then((text) => {
          posts.push(JSON.parse(text) as Record<string, unknown>);
        }),
      );
      return true;
    };
  }
  const win: Record<string, unknown> = {
    document,
    navigator,
    Blob,
    location: {
      origin: "https://my.example",
      pathname: options.pathname ?? "/sign-in",
      search: options.search ?? "",
      hash: options.hash ?? "",
      replace: (url: string) => replaced.push(url),
      reload: () => replaced.push("reload"),
    },
    performance: {
      now: () => now - navStart,
      getEntriesByType: (type: string) =>
        type === "navigation"
          ? [{ responseStart: 120.4, responseEnd: 180, domInteractive: 900 }]
          : [
              { name: "https://my.example/assets/index-A.js?v=1", transferSize: 96837, duration: 210.4 },
              { name: "https://my.example/other.js", transferSize: 1, duration: 1 },
              { name: "https://my.example/api/v1/session", startTime: 5000.2, responseEnd: 5400.7, transferSize: 1, duration: 400 },
            ],
    },
    addEventListener: (type: string, fn: Listener) => {
      windowListeners.set(type, [...(windowListeners.get(type) ?? []), fn]);
    },
    setInterval: (fn: () => void) => {
      tick = fn;
      return 1;
    },
    clearInterval: () => {
      cleared = true;
    },
  };
  win["window"] = win;

  runInNewContext(GUARD_SOURCE, { ...win, Date: FakeDate, window: win, document, navigator, Blob, JSON, Object, String, Math });

  return {
    win,
    body,
    posts,
    replaced,
    isCleared: () => cleared,
    advance(ms: number) {
      now += ms;
    },
    tick() {
      tick?.();
    },
    fire(type: string, event: Record<string, unknown>) {
      for (const fn of windowListeners.get(type) ?? []) fn(event);
    },
    async flush() {
      await Promise.all(pending.splice(0));
    },
  };
}

describe("boot-guard.js", () => {
  it("is plain ES5: no arrow, let/const, template, optional chaining, class or async", () => {
    const code = GUARD_SOURCE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/=>/);
    expect(code).not.toMatch(/\b(let|const|class|async|await|yield)\b/);
    expect(code).not.toMatch(/`/);
    expect(code).not.toMatch(/\?\./);
    expect(code).not.toMatch(/\?\?/);
    expect(code).not.toMatch(/\.\.\./);
  });

  it("is the first script in index.html, a same-origin file, before the theme bootstrap and the module", () => {
    const tag = '<script src="/boot-guard.js"></script>';
    expect(INDEX_SOURCE).toContain(tag);
    expect(INDEX_SOURCE.indexOf("<script")).toBe(INDEX_SOURCE.indexOf(tag));
    expect(INDEX_SOURCE.indexOf(tag)).toBeLessThan(INDEX_SOURCE.indexOf('src="/theme-bootstrap.js"'));
    expect(INDEX_SOURCE.indexOf(tag)).toBeLessThan(INDEX_SOURCE.indexOf('type="module"'));
    // No inline script anywhere: the production CSP forbids it.
    expect(INDEX_SOURCE).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
  });

  it("is signalled by the bundle: stage marks and BootSignal sit in main.tsx", () => {
    expect(MAIN_SOURCE).toContain("markBootStage('entry')");
    expect(MAIN_SOURCE).toContain("markBootStage('render')");
    expect(MAIN_SOURCE).toMatch(/<StrictMode>\s*<BootSignal \/>/);
  });

  it("reports an uncaught error with the path only and strips queries from the stack", async () => {
    const h = harness({ hash: "#tgWebAppData=query_id%3DAAH%26hash%3Dabc", search: "?signin=tok" });
    h.fire("error", {
      target: h.win,
      message: "SyntaxError: Unexpected token",
      filename: "https://my.example/assets/index-A.js?v=1#frag",
      lineno: 3,
      colno: 9,
      error: { name: "SyntaxError", stack: "SyntaxError\n at https://my.example/assets/index-A.js?v=1:3:9" },
    });
    await h.flush();
    expect(h.posts).toHaveLength(1);
    const post = h.posts[0];
    expect(post).toMatchObject({
      kind: "boot.error",
      surface: "tma",
      url: "/sign-in",
      stage: "guard",
      filename: "https://my.example/assets/index-A.js",
      lineno: 3,
      colno: 9,
      errorName: "SyntaxError",
    });
    const text = JSON.stringify(post);
    expect(text).not.toContain("query_id");
    expect(text).not.toContain("signin");
    expect(text).not.toContain("?v=1");
  });

  it("reports a failed same-origin script, ignores a blocked third-party one, and dedupes", async () => {
    const h = harness();
    const failed = (src: string) => ({ target: { tagName: "SCRIPT", src } });
    h.fire("error", failed("https://my.example/assets/react-vendor-X.js?z=1"));
    h.fire("error", failed("https://my.example/assets/react-vendor-X.js?z=1"));
    h.fire("error", failed("https://telegram.org/js/telegram-web-app.js"));
    h.fire("error", { target: { tagName: "IMG", src: "https://my.example/a.png" } });
    await h.flush();
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toMatchObject({ kind: "boot.resource", filename: "https://my.example/assets/react-vendor-X.js" });
  });

  it("sends at most five reports per page load, and unhandled rejections count", async () => {
    const h = harness();
    for (let i = 0; i < 9; i += 1) h.fire("unhandledrejection", { reason: { message: `rejected ${i}`, name: "Error" } });
    await h.flush();
    expect(h.posts).toHaveLength(5);
    expect(h.posts.every((p) => p["kind"] === "boot.rejection")).toBe(true);
  });

  it("falls back to fetch keepalive when sendBeacon is missing", async () => {
    const calls: Array<{ url: string; init: Record<string, unknown> }> = [];
    let now = 0;
    const win: Record<string, unknown> = {
      navigator: { userAgent: "UA", onLine: true },
      Blob,
      fetch: (url: string, init: Record<string, unknown>) => {
        calls.push({ url, init });
        return Promise.resolve();
      },
      location: { origin: "https://my.example", pathname: "/", search: "", hash: "" },
      addEventListener: (_t: string, fn: Listener) => {
        if (_t === "unhandledrejection") fn({ reason: new Error("x") });
      },
      setInterval: () => 1,
      clearInterval: () => undefined,
    };
    const document = { readyState: "loading", addEventListener: () => undefined, scripts: [], createElement: () => ({}) };
    win["window"] = win;
    win["document"] = document;
    class FakeDate {
      getTime() {
        return now;
      }
    }
    runInNewContext(GUARD_SOURCE, { ...win, Date: FakeDate, JSON, Object, String, Math });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/api/v1/client-errors");
    expect(calls[0].init).toMatchObject({ method: "POST", keepalive: true });
  });

  it("raises the retry card and a boot.timeout report after 15 s without the booted flag", async () => {
    const h = harness({ hash: "#tgWebAppData=secret" });
    h.fire("unhandledrejection", { reason: { message: "boom", name: "Error" } });
    h.advance(14900);
    h.tick();
    expect(h.body.children).toHaveLength(0);
    h.advance(200);
    h.tick();
    await h.flush();

    const card = h.body.children[0];
    expect(card.attrs["id"]).toBe("reiwa-boot-fallback");
    expect(card.children[0].children[0].text).toBe("Не удалось загрузить личный кабинет");
    expect(card.children[0].children[1].text).toBe("Перезагрузить");
    expect(card.children[0].children[2].text).toBe("boom");

    const timeout = h.posts.find((p) => p["kind"] === "boot.timeout");
    expect(timeout).toBeDefined();
    expect(timeout).toMatchObject({
      surface: "tma",
      assets: ["index-A.js:96837:210"],
      scripts: ["/boot-guard.js", "/assets/index-A.js"],
      swControlled: 0,
    });
    expect(JSON.stringify(timeout)).not.toContain("secret");
  });

  it("reloads with a cache-busting parameter that keeps the query and the Telegram fragment", () => {
    const h = harness({ pathname: "/renew", search: "?utm=a", hash: "#tgWebAppData=keep" });
    h.advance(15100);
    h.tick();
    const button = h.body.children[0].children[0].children[1];
    button.handlers["click"]?.();
    expect(h.replaced).toHaveLength(1);
    expect(h.replaced[0]).toMatch(/^\/renew\?utm=a&_r=\d+#tgWebAppData=keep$/);
  });

  it("shows nothing when the app has booted, and takes the card down when it boots late", async () => {
    const early = harness();
    early.win["__reiwaBooted"] = true;
    early.advance(3000);
    early.tick();
    await early.flush();
    expect(early.body.children).toHaveLength(0);
    expect(early.posts).toHaveLength(0);
    expect(early.isCleared()).toBe(true);

    const late = harness();
    late.advance(15100);
    late.tick();
    expect(late.body.children).toHaveLength(1);
    late.win["__reiwaBooted"] = true;
    late.advance(500);
    late.tick();
    await late.flush();
    expect(late.body.children).toHaveLength(0);
    expect(late.posts.map((p) => p["kind"])).toEqual(["boot.timeout", "boot.late"]);
  });

  it("sends one boot.slow report with stage timings when the app mounts after 4 s", async () => {
    const h = harness();
    h.win["__reiwaThemeDoneAt"] = 4100.6;
    h.advance(6000);
    h.win["__reiwaBootTimes"] = { entry: 5600, render: 5700, mounted: 6030 };
    h.win["__reiwaBooted"] = true;
    h.tick();
    h.tick();
    await h.flush();
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]).toMatchObject({
      kind: "boot.slow",
      message: "app mounted after 6030 ms",
      mountedMs: 6030,
      swControlled: 0,
      assets: ["index-A.js:96837:210"],
      timings: {
        guard: 30,
        theme: 4101,
        entry: 5600,
        render: 5700,
        mounted: 6030,
        ttfb: 120,
        html: 180,
        domInteractive: 900,
        sessionStart: 5000,
        sessionEnd: 5401,
      },
    });
    expect(h.isCleared()).toBe(true);
    expect(h.body.children).toHaveLength(0);
  });

  it("sends no boot.slow when the app mounts within 4 s", async () => {
    const h = harness();
    h.advance(3500);
    h.win["__reiwaBootTimes"] = { mounted: 3530 };
    h.win["__reiwaBooted"] = true;
    h.tick();
    await h.flush();
    expect(h.posts).toHaveLength(0);
  });

  const SLOW_TITLE = "Загрузка идёт дольше обычного, подождите";
  const FAILED_TITLE = "Не удалось загрузить личный кабинет";

  it("shows the neutral still-loading card, with a secondary button, when slow without any error", async () => {
    const h = harness();
    h.advance(15100);
    h.tick();
    await h.flush();
    const card = h.body.children[0];
    expect(card.children[0].children[0].text).toBe(SLOW_TITLE);
    expect(card.children[0].children[1].text).toBe("Перезагрузить");
    expect(card.children[0].children[1].style.cssText).toContain("background:transparent");
    // No error note on a page that is merely slow.
    expect(card.children[0].children).toHaveLength(2);
    // The report is the same as before.
    expect(h.posts.map((p) => p["kind"])).toEqual(["boot.timeout"]);
  });

  it("keeps the still-loading card until ~60 s, then calls it failed", async () => {
    const h = harness();
    h.advance(15100);
    h.tick();
    h.advance(40000);
    h.tick();
    expect(h.body.children).toHaveLength(1);
    expect(h.body.children[0].children[0].children[0].text).toBe(SLOW_TITLE);
    h.advance(5000);
    h.tick();
    expect(h.body.children).toHaveLength(1);
    const card = h.body.children[0];
    expect(card.children[0].children[0].text).toBe(FAILED_TITLE);
    expect(card.children[0].children[1].style.cssText).toContain("background:#4a6fff");
    // One timeout report, not one per card.
    await h.flush();
    expect(h.posts.filter((p) => p["kind"] === "boot.timeout")).toHaveLength(1);
  });

  it("goes straight to the failed card on a hard error, and upgrades a showing slow card when one arrives", async () => {
    const hard = harness();
    hard.fire("error", { target: hard.win, message: "SyntaxError: x", filename: "https://my.example/assets/a.js", error: { name: "SyntaxError" } });
    hard.advance(15100);
    hard.tick();
    expect(hard.body.children[0].children[0].children[0].text).toBe(FAILED_TITLE);

    const later = harness();
    later.advance(15100);
    later.tick();
    expect(later.body.children[0].children[0].children[0].text).toBe(SLOW_TITLE);
    later.fire("unhandledrejection", { reason: { message: "chunk failed", name: "Error" } });
    later.advance(300);
    later.tick();
    expect(later.body.children).toHaveLength(1);
    expect(later.body.children[0].children[0].children[0].text).toBe(FAILED_TITLE);
    expect(later.body.children[0].children[0].children[2].text).toBe("chunk failed");
  });

  it("does not count a blocked third-party script as a hard error", () => {
    const h = harness();
    h.fire("error", { target: { tagName: "SCRIPT", src: "https://telegram.org/js/telegram-web-app.js" } });
    h.advance(15100);
    h.tick();
    expect(h.body.children[0].children[0].children[0].text).toBe(SLOW_TITLE);
  });

  it("counts the wait from the start of the navigation, not from when the guard ran", async () => {
    // The guard ran 17 s after the navigation began (slow first bytes).
    const h = harness({ navAge: 17000 });
    h.tick();
    await h.flush();
    expect(h.body.children).toHaveLength(1);
    const timeout = h.posts.find((p) => p["kind"] === "boot.timeout");
    expect(timeout).toBeDefined();
    expect(Number(timeout?.["elapsedMs"])).toBeGreaterThanOrEqual(17000);

    const fresh = harness({ navAge: 17000 });
    fresh.win["__reiwaBooted"] = true;
    fresh.tick();
    expect(fresh.body.children).toHaveLength(0);
  });

  it("takes either card down when the app mounts, and reports boot.late", async () => {
    const h = harness();
    h.advance(15100);
    h.tick();
    expect(h.body.children).toHaveLength(1);
    h.win["__reiwaBooted"] = true;
    h.advance(500);
    h.tick();
    await h.flush();
    expect(h.body.children).toHaveLength(0);
    expect(h.posts.map((p) => p["kind"])).toEqual(["boot.timeout", "boot.late"]);
  });
});
