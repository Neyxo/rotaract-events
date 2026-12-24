// The developer screen, from events.json and status.json, with the status fields (warnings, unreadable).
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { fixture } from "../../test/fixture";
import { loadData } from "../../lib/data";
import { parseHash } from "../../lib/route";
import type { Status } from "../../lib/types";
import { Toast } from "../../components";
import Dev, { browserName, cardState, groupFailures, nextRun, outdated, runHealth } from "./Dev";

const STATUS: Status = {
  generated: "20261111T005856Z",
  events: 10,
  rotary_events: 2,
  with_image: 5,
  without_location: 1,
  clubs: { luzern: { events: 322, cancelled: 2, without_detail: 1 } },
  failures: [],
  commit: "",
  run: "",
};
let status: Status | null = STATUS;
let polaris: () => Promise<unknown> = async () => ({}); // a club's site, asked from the device
const run = (conclusion: string | null, created_at: string, i = 1) => ({
  html_url: "https://github.com/x/runs/" + i,
  event: "push",
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  created_at,
  updated_at: created_at.replace(":01:", ":09:"),
  head_sha: "abc1234ffff",
});
const RUNS = [run("success", "2026-11-11T08:01:00Z", 1), run("failure", "2026-11-10T08:01:00Z", 2)]; // null: status.json fails

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-11T10:00"));
  window.matchMedia ??= (q: string) => ({ matches: false, media: q }) as MediaQueryList;
  // every switch reloads the page; jsdom can't and says so on the console
  const error = console.error;
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    if (!String(a[0]).includes("Not implemented: navigation")) error(...a);
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url === "https://api.github.com/repos/x/runs/1")
        return {
          ok: true,
          json: async () => ({
            event: "schedule",
            display_title: "Build feeds",
            status: "completed",
            conclusion: "failure",
          }),
        };
      if (url === "https://api.github.com/repos/x/runs/1/jobs")
        return {
          ok: true,
          json: async () => ({
            jobs: [
              {
                html_url: "https://github.com/x/job/9",
                status: "completed",
                conclusion: "failure",
                started_at: "2026-11-11T09:00:00Z",
                completed_at: "2026-11-11T09:07:00Z",
                steps: [
                  { name: "Set up job", status: "completed", conclusion: "success" },
                  { name: "Build the app", status: "completed", conclusion: "success" },
                  { name: "Feed tests", status: "completed", conclusion: "skipped" },
                  { name: "Fail if a club failed", status: "completed", conclusion: "failure" },
                ],
              },
            ],
          }),
        };
      if (url.endsWith("/commits?per_page=20"))
        return {
          ok: true,
          json: async () => [
            {
              sha: "abc1234ffff",
              html_url: "https://github.com/x/commit/abc1234",
              commit: { message: "Fix the map\n\nbody", author: { date: "2026-11-11T08:00:00Z" } },
            },
          ],
        };
      if (url.endsWith("/runs?per_page=30")) return { ok: true, json: async () => ({ workflow_runs: RUNS }) };
      if (url.endsWith("/robots.txt")) return polaris();
      if (url === "status.json") {
        if (!status) throw new Error("offline");
        return { ok: true, json: async () => structuredClone(status) };
      }
      return { ok: true, json: async () => structuredClone(fixture) };
    }),
  );
  await loadData();
});
afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  status = STATUS;
});

const texts = (els: HTMLElement[]) => els.map((n) => n.textContent);
async function show(hash = "#/dev") {
  const r = render(
    <>
      <Dev route={parseHash(hash)} />
      <Toast />
    </>,
  );
  await act(async () => {
    await new Promise((res) => setTimeout(res, 0));
  });
  return r;
}
/** a page under #/dev (#/dev itself without id), rendered; queries inside its main */
async function page(id = "") {
  cleanup();
  await show(id ? "#/dev/" + id : "#/dev");
  return within(document.querySelector("main")!);
}

describe("nextRun", () => {
  it("is the next 03:20 local time", () => {
    expect(nextRun(new Date("2026-11-12T09:54:00Z")).toISOString()).toBe("2026-11-13T02:20:00.000Z");
    expect(nextRun(new Date("2026-11-12T01:00:00Z")).toISOString()).toBe("2026-11-12T02:20:00.000Z");
  });
});

describe("runHealth", () => {
  it("green when every finished run worked, yellow for an older failure, red when the last one failed", () => {
    expect(
      runHealth([
        run("success", "2026-11-11T08:01:00Z"),
        run("cancelled", "2026-11-10T08:01:00Z"),
        run("success", "2026-11-01T08:01:00Z"),
      ]),
    ).toEqual({ level: "ok", text: "All 2 runs worked since 1 Nov 2026" });
    expect(runHealth(RUNS)).toEqual({ level: "warn", text: "Last run worked · 1 of 2 failed since 10 Nov 2026" });
    expect(runHealth([run(null, "2026-11-12T08:01:00Z"), ...RUNS.slice(1), RUNS[1]!]).level).toBe("bad");
    expect(runHealth([]).level).toBe("warn");
  });
});

describe("cardState", () => {
  const at = (ageHours: number, runs: ReturnType<typeof run>[] | null = RUNS, failures = 0) =>
    cardState({ runs, failures, ageHours });
  it("green when the last run worked, whatever older runs did; yellow only while a run is going; red for a failed last run, failures or old data", () => {
    expect(at(8)).toMatchObject({ all: "ok", app: "ok", data: "ok", running: null }); // an older run failed: the strip shows it
    expect(at(8, null)).toMatchObject({ all: "ok", app: "ok", data: "ok" }); // a local build
    const going = run(null, "2026-11-11T09:58:00Z", 3);
    expect(at(8, [going, ...RUNS])).toMatchObject({ all: "warn", app: "warn", data: "ok", running: going });
    // a failed push: the app it should have built isn't live; the data is as it was
    expect(at(8, [run("failure", "2026-11-11T09:00:00Z"), ...RUNS])).toMatchObject({
      all: "bad",
      app: "bad",
      data: "ok",
    });
    expect(at(8, [run("cancelled", "2026-11-11T09:00:00Z"), ...RUNS]).all).toBe("ok"); // replaced by a newer push
    expect(at(31)).toMatchObject({ all: "bad", app: "ok", data: "bad" }); // the app's banner shows from 30 h
    expect(at(8, RUNS, 1)).toMatchObject({ all: "bad", app: "ok", data: "bad" });
    // the failed run is the one that built this page: it published, only clubs are missing
    const failed = run("failure", "2026-11-11T09:00:00Z", 7);
    expect(cardState({ runs: [failed], failures: 1, ageHours: 8, built: failed.html_url })).toMatchObject({
      app: "ok",
      data: "bad",
    });
  });
});

describe("groupFailures", () => {
  it("one entry per reason, whole clubs apart from single events, anything else as it is", () => {
    const down = "no connection to the server (timed out)";
    const brake = "this run would cancel 6 of 12 upcoming events; refused: check Polaris";
    expect(
      groupFailures([brake, `bern 12: ${down}`, `luzern: ${down}`, `bern 13 detail: ${down}`, `basel: ${down}`], {
        luzern: "Luzern",
        bern: "Bern",
        basel: "Basel",
      }),
    ).toEqual([
      { reason: down, what: "Not read (2): Luzern, Basel. Single events: Bern 2" },
      { reason: brake, what: "" },
    ]);
  });
});

describe("outdated", () => {
  it("names the commit of the last successful run when this page was built from another one", () => {
    expect(outdated(RUNS, "abc1234")).toBeNull();
    expect(outdated(RUNS, "0000000")).toBe("abc1234");
    expect(outdated([run(null, "2026-11-11T09:00:00Z"), ...RUNS], "0000000")).toBe("abc1234"); // a running one isn't live yet
    expect([outdated(RUNS, ""), outdated(null, "0000000")]).toEqual([null, null]); // a local build; no runs read
  });
});

describe("browserName", () => {
  it("names the browser and its version, Samsung's and Edge's before the Chrome they also claim", () => {
    const android = "Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko)";
    expect(browserName(`${android} SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36`)).toBe(
      "Samsung Internet 27.0",
    );
    expect(browserName(`${android} Chrome/131.0.6778.39 Mobile Safari/537.36`)).toBe("Chrome 131.0.6778.39");
    expect(browserName(`${android} Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0.2903.70`)).toBe(
      "Edge 131.0.2903.70",
    );
    expect(
      browserName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1"),
    ).toBe("Safari 18.1");
    expect(browserName("curl/8")).toBe("unknown");
  });
});

describe("developer screen", () => {
  it("overview: overall state, the runs as dots, the build's age and a card per page", async () => {
    status = { ...STATUS, run: "https://github.com/x/runs/1" };
    const m = await page();
    // an older run failed: only the strip and its line say so, the card stays green
    expect(document.querySelector(".devhealth")!.className).toBe("devhealth ok");
    m.getByText("All good");
    m.getByText("Last update");
    expect(document.querySelectorAll(".devstrip i").length).toBe(2);
    expect(m.getByRole("link", { name: "Run history" }).getAttribute("href")).toBe("#/dev/runs");
    // the app (built when the tests started, so its age is not pinned here) apart from the data it shows, each age in its own place
    const [app, data] = [...document.querySelectorAll<HTMLElement>(".devlight")];
    expect(app!.className).toBe("devlight ok");
    expect(app!.querySelector("span")!.textContent).toMatch(/^version \d+\.\d+\.\d+$/);
    expect(app!.querySelector("time")!.textContent).toMatch(/^\d+ (min|h) ago$/);
    expect(app!.querySelector("small")!.textContent).toMatch(/ · (local build|commit [0-9a-f]{7})$/);
    expect(data!.className).toBe("devlight ok"); // 8 h old: a night's run that starts late is fine
    expect(data!.querySelector("time")!.textContent).toBe("8 h ago");
    expect(data!.querySelector("small")!.textContent).toBe("11 Nov, 01:58 · local run");
    m.getByText(/^Next reading about /);
    m.getByText("✓ No failures in the last run");
    expect(
      m
        .getAllByRole("link")
        .filter((a) => a.classList.contains("more"))
        .map((a) => a.getAttribute("href")),
    ).toEqual([
      "#/dev/runs",
      "#/dev/commits",
      "#/dev/build",
      "#/dev/links",
      "#/dev/app",
      "#/dev/dark",
      "#/dev/preview",
      "#/dev/device",
      "#/dev/checks",
      "#/dev/clubs",
      "#/dev/feeds",
    ]);
    m.getByRole("link", { name: "Source & data on GitHub" });
  });

  it("overview turns red on failures and lists the warnings", async () => {
    status = {
      ...STATUS,
      failures: ["bern: the server had an internal error (HTTP 500)"],
      instagram: { state: "error", note: "the token is expired", clubs: {} },
      warnings: ["luzern: 2 agenda list item(s) without a readable date"],
      commit: "abc1234",
    };
    const m = await page();
    expect(document.querySelector(".devstrip")).toBeNull(); // a local build: no runs asked from GitHub
    m.getByText("Something is broken");
    expect(document.querySelector(".devhealth")!.className).toBe("devhealth bad");
    expect([...document.querySelectorAll(".devlight")].map((l) => l.className)).toEqual([
      "devlight ok",
      "devlight bad",
    ]);
    m.getByText("the server had an internal error (HTTP 500)");
    m.getByText("Not read (1): Bern");
    expect(m.getByText("Instagram: the token is expired").className).toBe("devstate warn");
    expect(m.queryByText(/No failures/)).toBeNull();
    expect(m.getByText("luzern: 2 agenda list item(s) without a readable date").className).toBe("devstate warn");
    expect(document.querySelectorAll<HTMLElement>(".devlight small")[1]!.textContent).toMatch(
      / · run of commit abc1234$/,
    );
  });

  it("a run without connection: this device asks Polaris itself, so a block is told from an outage", async () => {
    status = { ...STATUS, failures: ["bern: no connection to the server (timed out)"] };
    (await page()).getByText(/^Polaris answers this device right now\./);
    polaris = () => Promise.reject(new TypeError("Failed to fetch"));
    (await page()).getByText(/^Polaris doesn't answer this device either/);
    polaris = async () => ({});
    status = { ...STATUS, failures: ["bern: the server had an internal error (HTTP 500)"] };
    expect((await page()).queryByText(/Polaris (answers|doesn)/)).toBeNull();
  });

  it("runs and commits pages, the run that built this page marked", async () => {
    status = { ...STATUS, run: "https://github.com/x/runs/1" };
    let m = await page("runs");
    m.getByRole("heading", { level: 1, name: "Runs" });
    expect(m.getByRole("link", { name: "‹ Developer" }).getAttribute("href")).toBe("#/dev");
    m.getByRole("link", { name: "success · push · abc1234 · 8 min" });
    m.getByRole("link", { name: "failure · push · abc1234 · 8 min" });
    m.getByText(/· this build$/);
    m = await page("commits");
    expect(m.getByRole("link", { name: "abc1234 Fix the map" }).getAttribute("href")).toBe(
      "https://github.com/x/commit/abc1234",
    );
  });

  it("dark mode check: what the page is told, the samples, and a declaration that is stored for the next load", async () => {
    document.documentElement.dataset.theme = "light";
    const m = await page("dark");
    m.getByRole("heading", { level: 1, name: "Dark mode check" });
    const report = Object.fromEntries(
      [...document.querySelectorAll(".devdark div")].map((d) => [
        d.querySelector("dt")!.textContent,
        d.querySelector("dd")!.textContent,
      ]),
    );
    expect(report).toMatchObject({
      "Theme in use": "light",
      "Theme chosen in Settings": "none",
      "Forced darkening found at start": "no",
    });
    expect(document.querySelectorAll(".devsamples li").length).toBe(14);
    fireEvent.change(m.getByRole("combobox", { name: "Declare a colour scheme" }), { target: { value: "dark" } });
    expect([localStorage.getItem("rac.devScheme"), localStorage.getItem("rac.dev")]).toEqual(['"dark"', "true"]);
    localStorage.removeItem("rac.devScheme");
    localStorage.removeItem("rac.dev");
  });

  it("build page: the run's steps, counts and links", async () => {
    status = { ...STATUS, run: "https://github.com/x/runs/1", commit: "abc1234" };
    const build = await page("build");
    build.getByText(/^App version \d+\.\d+\.\d+ · test build · built .+ ago · (local build|commit [0-9a-f]{7})\.$/);
    build.getByText(/^The events were read 11 Nov, 01:58, 8 h ago; published by the run of commit abc1234, below\. /);
    expect(build.getByText("Run: failure · nightly · 7 min").className).toBe("devstate bad");
    expect(texts([...build.getAllByRole("list")[0]!.querySelectorAll("li")])).toEqual([
      "✓Build the app",
      "–Feed tests",
      "✗Fail if a club failed",
    ]);
    expect(build.getByRole("link", { name: "Open the log on GitHub" }).getAttribute("href")).toBe(
      "https://github.com/x/job/9",
    );
    for (const label of ["upcoming", "in the app", "international", "Rotary layer", "members only", "cancelled"])
      build.getByText(label);
    expect(build.getByRole("link", { name: "status.json" }).getAttribute("href")).toBe("status.json");
    expect(build.getByRole("link", { name: "events.json" }).getAttribute("href")).toBe("events.json");
    expect(build.getByRole("link", { name: "Map" }).getAttribute("href")).toBe("#/map");
  });

  it("Instagram layer and side lists from status.json", async () => {
    status = {
      ...STATUS,
      notes: [],
      instagram: { state: "off", note: "the INSTAGRAM_TOKEN or INSTAGRAM_USER_ID secret is not set", clubs: {} },
    };
    let build = await page("build");
    build.getByText("Instagram layer: off, the INSTAGRAM_TOKEN or INSTAGRAM_USER_ID secret is not set.");
    build.getByText("✓ Side lists not updated: none");
    status = {
      ...STATUS,
      instagram: {
        state: "error",
        note: "the token is expired or invalid: renew the INSTAGRAM_TOKEN secret",
        clubs: {},
      },
    };
    build = await page("build");
    expect(build.getByText(/^Instagram layer: failed, the token is expired/).className).toBe("devstate warn");
    status = {
      ...STATUS,
      notes: ["bern news: HTTP 500 (kept the last list)"],
      instagram: { state: "on", note: "", clubs: { luzern: 6, bern: "Graph error 100 (OAuthException)" } },
    };
    build = await page("build");
    expect(build.getByText(/^Instagram layer: on, 1 of 2 clubs with pictures, 1 could not be read/).className).toBe(
      "devstate warn",
    );
    build.getByText("Side lists not updated (1)");
    const clubs = await page("clubs");
    clubs.getByText(/ · 6 Instagram posts$/);
    clubs.getByText(/ · Instagram: Graph error 100 \(OAuthException\)$/);
  });

  it("without the Instagram report (older runs) the line is guessed from the data", async () => {
    const build = await page("build");
    build.getByText(/^Instagram layer: (on, \d+ clubs with pictures|off \(no pictures in this build\))\.$/);
    expect(build.queryByText(/Side lists/)).toBeNull();
  });

  it("falls back when status.json can't be loaded", async () => {
    status = null;
    (await page()).getByText("status.json could not be loaded");
    expect((await page("clubs")).getAllByText(/upcoming · \? in history$/).length).toBeGreaterThan(0);
  });

  it("club rows: history, cancelled, missing details and unreadable dates, Rotary districts included", async () => {
    status = { ...STATUS, unreadable: { luzern: 3 } };
    const clubs = await page("clubs");
    const chip = clubs.getAllByRole("link").find((a) => a.getAttribute("href") === "#/club/luzern")!;
    const row = within(chip.parentElement!);
    row.getByText(/^\d+ upcoming · 322 in history · 2 cancelled · 1 without details · 3 with no readable date$/);
    expect(row.getByRole("link", { name: ".ics" }).getAttribute("href")).toBe("luzern.ics");
    expect(
      clubs
        .getAllByRole("link")
        .some(
          (a) => a.getAttribute("href")?.startsWith("#/club/") && a.getAttribute("aria-label")?.startsWith("Rotary"),
        ),
    ).toBe(true);
  });

  it("calendar feeds: all clubs first, then a feed per club under its district", async () => {
    const feeds = await page("feeds");
    feeds.getByRole("heading", { level: 1, name: "Calendar feeds" });
    const box = document.querySelector("main .feeds")!;
    expect(box.firstElementChild!.textContent).toMatch(/^All Rotaract events .+\d+ upcoming/);
    expect(box.querySelectorAll("h3").length).toBeGreaterThan(0);
    expect(box.querySelector('a[href="#/club/luzern"]')).not.toBeNull();
  });

  it("with developer mode off nothing shows as on, and turning a switch on turns developer mode on", async () => {
    localStorage.setItem("rac.dev", "false");
    localStorage.setItem("rac.devDate", JSON.stringify("2027-08-01"));
    const preview = await page("preview");
    const date = preview.getByLabelText("Pretend date") as HTMLInputElement;
    expect(date.value).toBe("");
    fireEvent.change(date, { target: { value: "2027-08-01" } });
    expect(localStorage.getItem("rac.dev")).toBe("true");
  });

  it("preview switches store their key; the date gets a Real date button", async () => {
    localStorage.setItem("rac.dev", "true");
    localStorage.setItem("rac.devGuest", "true");
    localStorage.setItem("rac.devDate", JSON.stringify("2026-12-20"));
    const preview = await page("preview");
    const row = (label: string) => within(preview.getByText(label).parentElement!);
    expect(row("See the app as a guest").getByRole("button", { name: "On" }).getAttribute("aria-pressed")).toBe("true");
    expect(row("See the app as a guest").getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe(
      "false",
    );
    expect(row("Mark three events as new").getByRole("button", { name: "Off" }).getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect((preview.getByLabelText("Pretend date") as HTMLInputElement).value).toBe("2026-12-20");
    fireEvent.click(row("Show the old-data banner").getByRole("button", { name: "On" }));
    expect(localStorage.getItem("rac.devStale")).toBe("true");
    expect(localStorage.getItem("rac.dev")).toBe("true");
    fireEvent.click(preview.getByRole("button", { name: "Real date" }));
    expect(localStorage.getItem("rac.devDate")).toBe('""');
  });

  it("stored keys: listed sorted, guide card reset, delete and clear keep developer mode", async () => {
    localStorage.setItem("rac.lang", '"de"');
    localStorage.setItem("rac.dev", "true");
    localStorage.setItem("rac.guideSeen", "true");
    fireEvent.click((await page("preview")).getByRole("button", { name: "Show the New-in-the-club card again" }));
    expect(localStorage.getItem("rac.guideSeen")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Done: it is back on Home");
    const device = await page("device");
    device.getByRole("heading", { name: "Stored on this device (2)" });
    expect(texts(device.getAllByText(/^rac\./, { selector: "code" }))).toEqual(["rac.dev", "rac.lang"]);
    vi.stubGlobal("confirm", () => true);
    fireEvent.click(within(device.getByText("rac.lang").parentElement!).getByRole("button", { name: "Delete" }));
    expect(localStorage.getItem("rac.lang")).toBeNull();
    localStorage.setItem("rac.saved", "[]");
    await act(async () => {
      fireEvent.click(device.getByRole("button", { name: "Clear all app data" }));
    });
    expect(localStorage.getItem("rac.dev")).toBe("true");
  });

  it("installed app page: links naming the app's package once it is given, kept for the next visit", async () => {
    const m = await page("app");
    expect(m.queryByRole("link", { name: /^R · / })).toBeNull();
    fireEvent.change(m.getByRole("textbox", { name: "Package name of the installed app" }), {
      target: { value: " org.chromium.webapk.a1_v2;x " },
    });
    expect(m.getByRole("link", { name: /^R · / }).getAttribute("href")).toBe(
      "intent://localhost:3000/#Intent;scheme=https;package=org.chromium.webapk.a1_v2x;end",
    );
    expect(m.getByRole("link", { name: /^S · / }).getAttribute("href")).toMatch(
      /;S\.browser_fallback_url=.+noapp-test.+;end$/,
    );
    expect(localStorage.getItem("rac.devPkg")).toBe('"org.chromium.webapk.a1_v2x"');
  });

  it("content checks fold their lists or say none", async () => {
    const checks = await page("checks");
    const titles = [
      "Upcoming events without a place",
      "Upcoming events with a place the map can't find",
      "Upcoming events without a picture",
      "Upcoming events without a description",
      "Clubs with no upcoming event",
      "Texts missing in a language",
    ];
    for (const t of titles) expect(checks.getByText(new RegExp(`^(✓ )?${t}`)).textContent).toMatch(/ \(\d+\)$|: none$/);
    const link = checks.queryAllByRole("link").find((a) => a.getAttribute("href")?.startsWith("#/event/"));
    if (link) expect(link.textContent).toMatch(/ · .+ · /);
  });
});
