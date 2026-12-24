// The developer screen: reached from the Dev button in the top bar once developer mode is on (Settings, ten taps on "made by").
// English only: it is for the people who run the app.
import { useEffect, useState, type ReactNode } from "react";
import { I18N, t, tx } from "../../i18n";
import { club, freshness, OLD_HOURS } from "../../lib/data";
import { clubVars, cx, DISTRICT_IDS, DISTRICTS } from "../../lib/color";
import { dayLine, fmt, isPast, racYear, racYearLabel } from "../../lib/dates";
import { devFlag } from "../../lib/dev";
import { appUrl, chromeIntent, getInstallPrompt, installState, standalone } from "../../lib/install";
import { href } from "../../lib/route";
import { store, type StoreKey, type StoreKeys } from "../../lib/store";
import type { Club, Event, Status } from "../../lib/types";
import type { ScreenProps } from "../../App";
import {
  ClubMark,
  clubLabel,
  FeedRow,
  feedUrls,
  Footer,
  goUrl,
  MoreLink,
  toast,
  useData,
  type IconName,
} from "../../components";
import { playFestive } from "../../components/Festive/Festive";
import Sorting from "../../components/Sorting/Sorting";
import Bingo from "../../components/Bingo/Bingo";
import { OATH } from "../../components/Clicker/Oath";
import { version } from "../../../../package.json";

/** status.json as written by the feed run; on a fetch error only clubs and failures are known */
type Stat = Pick<Status, "clubs" | "failures"> & Partial<Omit<Status, "clubs" | "failures">>;
interface Device {
  reg: ServiceWorkerRegistration | undefined;
  names: string[];
  cached: number;
  keys: string[];
}
type PreviewKey = Extract<StoreKey, "rac.devGuest" | "rac.devNew" | "rac.devStale" | "rac.devSchemeRule">;

const REPO = __REPO__;
const ALL_RUNS = `${REPO}/actions/workflows/feeds.yml`;
// a reload, not a re-render: the switches are read once at start (pretend date, guest settings in loadData)
const reload = () => location.reload();

function useStatus(): Stat | null {
  const [st, setSt] = useState<Stat | null>(null);
  useEffect(() => {
    fetch("status.json", { cache: "no-cache" })
      .then((r) => r.json() as Promise<Stat>)
      .catch((): Stat => ({ clubs: {}, failures: ["status.json could not be loaded"] }))
      .then(setSt);
  }, []);
  return st;
}

async function readDevice(): Promise<Device> {
  const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration() : undefined;
  // this app's caches only: other projects on the same github.io origin share Cache Storage
  const names = "caches" in window ? (await caches.keys()).filter((n) => n.startsWith("rac-")) : [];
  let cached = 0;
  for (const n of names) cached += (await (await caches.open(n)).keys()).length;
  const keys = Object.keys(localStorage)
    .filter((k) => k.startsWith("rac."))
    .sort();
  return { reg, names, cached, keys };
}

function Btn({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button type="button" className="linkbtn" onClick={onClick}>
      {label}
    </button>
  );
}
function Link({ label, to }: { label: string; to: string }) {
  return (
    <a className="linkbtn" href={to} target={/^https?:/.test(to) ? "_blank" : undefined} rel="noopener">
      {label}
    </a>
  );
}
function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="setrow">
      <span>{label}</span>
      {children}
    </div>
  );
}
function Count({ label, n }: { label: string; n: number }) {
  return (
    <div>
      <b>{n}</b>
      <span>{label}</span>
    </div>
  );
}
/** a check: folded list with its count, or a green "none" */
function Fold({ title, items }: { title: string; items: ReactNode[] }) {
  if (!items.length) return <p className="devok">{`✓ ${title}: none`}</p>;
  return (
    <details>
      <summary>{`${title} (${items.length})`}</summary>
      <div className="devlist">{items}</div>
    </details>
  );
}
/** ClubChip for a club object: the Rotary districts are not among the clubs while their layer is off, and adding them there would
 *  leak them into the other screens */
function Chip({ c }: { c: Club }) {
  return (
    <a className="chip club" href={href("club", c.id)} style={clubVars(c.color)} aria-label={clubLabel(c)}>
      <ClubMark c={c} />
      {c.short}
    </a>
  );
}

/** the Instagram line: from status.json when the run wrote it (older runs did not), else guessed from the pictures in the data */
function Instagram({ st, insta }: { st: Stat; insta: number }) {
  const ig = st.instagram;
  if (!ig)
    return (
      <p className="meta">
        {insta
          ? `Instagram layer: on, ${insta} clubs with pictures.`
          : "Instagram layer: off (no pictures in this build)."}
      </p>
    );
  const errors = Object.entries(ig.clubs).filter(([, v]) => typeof v === "string");
  if (ig.state === "off") return <p className="meta">{`Instagram layer: off, ${ig.note}.`}</p>;
  if (ig.state === "error")
    return (
      <p className="devstate warn">
        <i />
        {`Instagram layer: failed, ${ig.note}. No pictures in this build.`}
      </p>
    );
  const level = errors.length ? "warn" : "ok";
  const withPosts = Object.values(ig.clubs).filter((v) => typeof v === "number" && v > 0).length;
  return (
    <p className={cx("devstate", level)}>
      <i />
      {`Instagram layer: on, ${withPosts} of ${Object.keys(ig.clubs).length} clubs with pictures` +
        (errors.length ? `, ${errors.length} could not be read (see Clubs and layers)` : "")}
    </p>
  );
}

/** the workflow's cron: 17 2 * * * (UTC), once a night; a push of the scraper or the club list reads the clubs too */
export function nextRun(n = new Date()): Date {
  const d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate(), 2, 17));
  if (d <= n) d.setUTCDate(d.getUTCDate() + 1);
  return d;
}

interface GhStep {
  name: string;
  status: string;
  conclusion: string | null;
}
interface GhJob {
  html_url: string;
  status: string;
  conclusion: string | null;
  started_at: string;
  completed_at: string | null;
  steps?: GhStep[];
}
interface GhRun {
  event: string;
  display_title: string;
  status: string;
  conclusion: string | null;
}
const MARK: Record<string, string> = { success: "✓", failure: "✗", cancelled: "✗", skipped: "–" };
// GitHub's own bookkeeping steps say nothing about the build
const ownStep = (s: GhStep) => !/^(Set up job|Complete job|Post )/.test(s.name);

/** The run that built this version, read from GitHub's public API when this page opens: what started it, and each step with its
 *  outcome. The full log stays on GitHub. */
function Run({ url }: { url: string }) {
  const [r, setR] = useState<{ run: GhRun; jobs: GhJob[] } | "error" | null>(null);
  useEffect(() => {
    const api = url.replace("https://github.com/", "https://api.github.com/repos/");
    const get = <T,>(u: string) =>
      fetch(u).then((x) => {
        if (!x.ok) throw new Error(String(x.status));
        return x.json() as Promise<T>;
      });
    Promise.all([get<GhRun>(api), get<{ jobs: GhJob[] }>(api + "/jobs")]).then(
      ([run, j]) => setR({ run, jobs: j.jobs }),
      () => setR("error"),
    );
  }, [url]);
  if (r === null) return <p className="meta">Loading the run…</p>;
  if (r === "error") return <p className="meta">The run could not be read from GitHub (offline or rate limit).</p>;
  const { run, jobs } = r;
  const state = run.conclusion ?? run.status;
  const job = jobs[0];
  const mins = job?.completed_at ? Math.round((Date.parse(job.completed_at) - Date.parse(job.started_at)) / 6e4) : null;
  return (
    <div className="devrun">
      <p className={cx("devstate", runClass(state, !!run.conclusion))}>
        <i />
        {`Run: ${state.replace("_", " ")} · ${run.event === "schedule" ? "nightly" : run.event}` +
          (mins != null ? ` · ${mins} min` : "")}
      </p>
      {run.event === "push" ? <p className="meta">{run.display_title}</p> : null}
      <ol className="devsteps">
        {jobs
          .flatMap((j) => (j.steps ?? []).filter(ownStep))
          .map((s, i) => {
            const k = s.conclusion ?? s.status;
            return (
              <li key={i} className={k}>
                <b>{MARK[k] ?? "○"}</b>
                <span>{s.name}</span>
              </li>
            );
          })}
      </ol>
      {job ? (
        <div className="links">
          <Link label="Open the log on GitHub" to={job.html_url} />
        </div>
      ) : null}
    </div>
  );
}

interface GhCommit {
  sha: string;
  html_url: string;
  commit: { message: string; author: { date: string } };
}
interface GhRunRow {
  html_url: string;
  event: string;
  status: string;
  conclusion: string | null;
  created_at: string;
  updated_at: string;
  head_sha: string;
}
const API = REPO.replace("https://github.com/", "https://api.github.com/repos/");
const RUNS = `${API}/actions/workflows/feeds.yml/runs?per_page=30`;
const COMMITS = `${API}/commits?per_page=20`;
// one request per address and page load: the overview and the runs page share the list, and GitHub allows 60 calls an hour
const cache = new Map<string, Promise<unknown>>();
function gh<T>(u: string): Promise<T> {
  if (!cache.has(u))
    cache.set(
      u,
      fetch(u)
        .then((x) => {
          if (!x.ok) throw new Error(String(x.status));
          return x.json();
        })
        .catch((e) => {
          cache.delete(u);
          throw e;
        }),
    );
  return cache.get(u) as Promise<T>;
}
/** a GitHub read: null while loading (or without u), "error" when offline or rate-limited */
function useGh<T>(u: string | null): T | "error" | null {
  const [r, setR] = useState<T | "error" | null>(null);
  useEffect(() => {
    if (u) gh<T>(u).then(setR, () => setR("error"));
  }, [u]);
  return r;
}
const when = (d: string) => fmt.stamp.format(new Date(d));
type Level = "ok" | "warn" | "bad";
const WORST: Level[] = ["ok", "warn", "bad"];
const worst = (...l: Level[]) => WORST[Math.max(...l.map((x) => WORST.indexOf(x)))]!;
/** a run in the history: one that failed is bad; one still running, cancelled or skipped only a warning */
const runLevel = (x: GhRunRow): Level => {
  if (x.conclusion === "success") return "ok";
  return x.conclusion && x.conclusion !== "cancelled" && x.conclusion !== "skipped" ? "bad" : "warn";
};
/** the run that is shown: green when it worked, red when it ended otherwise, yellow while it runs */
const runClass = (state: string, ended: boolean): Level => {
  if (state === "success") return "ok";
  return ended ? "bad" : "warn";
};
/** how old the data is, in hours: fine until the app shows its banner (30 h); a nightly run that starts late is no problem */
const levelOfAge = (hours: number): Level => (hours < OLD_HOURS ? "ok" : "bad");

/** The card's three lights. Only the newest finished run counts (older failures show in the strip of dots alone), and yellow
 *  means one thing: a run is going right now. The app is red when the last run failed (what it should have built isn't live),
 *  unless it is the run that built this page: that one published and failed for the clubs it could not read;
 *  the data goes by its own age and the clubs it could not read, since a failed push leaves the last events as they were. */
export function cardState({
  runs,
  failures,
  ageHours,
  built,
}: {
  runs: GhRunRow[] | null;
  failures: number;
  ageHours: number;
  /** the run that built this page (status.json) */
  built?: string;
}): { all: Level; app: Level; data: Level; running: GhRunRow | null } {
  const running = runs?.find((r) => r.status !== "completed") ?? null;
  const last = runs?.find(
    (r) => r.status === "completed" && r.conclusion !== "cancelled" && r.conclusion !== "skipped",
  );
  let app: Level = "ok";
  if (last && last.conclusion !== "success" && last.html_url !== built) app = "bad";
  else if (running) app = "warn";
  const data = worst(levelOfAge(ageHours), failures ? "bad" : "ok");
  return { all: worst(app, data), app, data, running };
}
/** a page from before the last successful run: what it says about the app is that of an older version */
export const outdated = (runs: GhRunRow[] | null, commit: string): string | null => {
  const live = runs?.find((r) => r.conclusion === "success");
  return commit && live && !live.head_sha.startsWith(commit) ? live.head_sha.slice(0, 7) : null;
};
const HEALTH_TEXT: Record<Level, string> = { ok: "All good", warn: "Updating", bad: "Something is broken" };

/** the runs' history in one line: green when every finished run worked, yellow when an older one failed, red when the last one did.
 *  Cancelled runs (a newer push replaced them) don't count. */
export function runHealth(runs: GhRunRow[]): { level: Level; text: string } {
  const done = runs.filter(
    (r) => r.status === "completed" && r.conclusion !== "cancelled" && r.conclusion !== "skipped",
  );
  const failed = done.filter((r) => r.conclusion !== "success");
  if (!done.length) return { level: "warn", text: "No finished run yet" };
  const since = ` since ${fmt.date.format(new Date(done.at(-1)!.created_at))}`;
  if (done[0]!.conclusion !== "success")
    return {
      level: "bad",
      text: "Last run failed" + (failed.length > 1 ? ` · ${failed.length} of ${done.length} failed${since}` : ""),
    };
  if (failed.length)
    return { level: "warn", text: `Last run worked · ${failed.length} of ${done.length} failed${since}` };
  return { level: "ok", text: `All ${done.length} runs worked${since}` };
}

/** The failures of a run by their reason, the most frequent first: a server that is down fails every club the same way. The feed
 *  writes "<club>: <reason>" for a whole club, "<club> <event id>: <reason>" for one event; anything else stays as it is. */
export function groupFailures(failures: string[], names: Record<string, string>): { reason: string; what: string }[] {
  const by = new Map<string, { clubs: string[]; events: Map<string, number> }>();
  for (const f of failures) {
    const [, id = "", event, why = ""] = /^(\S+?)( [^:]+)?: (.*)$/s.exec(f) ?? [];
    const name = names[id];
    const g = by.get(name ? why : f) ?? { clubs: [], events: new Map<string, number>() };
    by.set(name ? why : f, g);
    if (name && event) g.events.set(name, (g.events.get(name) ?? 0) + 1);
    else if (name) g.clubs.push(name);
  }
  return [...by]
    .sort(([, a], [, b]) => b.clubs.length - a.clubs.length || b.events.size - a.events.size)
    .map(([reason, { clubs, events }]) => ({
      reason,
      what: [
        clubs.length ? `Not read (${clubs.length}): ${clubs.join(", ")}` : "",
        events.size ? `Single events: ${[...events].map(([n, k]) => `${n} ${k}`).join(", ")}` : "",
      ]
        .filter(Boolean)
        .join(". "),
    }));
}

/** Is Polaris down, or can only GitHub not reach it? This device asks one club's site itself. The answer can't be read (the site
 *  allows no other origin), but that there is one is enough. It is the state now, not at the time of the run. */
function BlockCheck({ url }: { url: string }) {
  const [up, setUp] = useState<boolean | null>(null);
  useEffect(() => {
    fetch(url + "/robots.txt", { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(10_000) }).then(
      () => setUp(true),
      () => setUp(false),
    );
  }, [url]);
  if (up === null) return <p>Checking whether Polaris answers this device…</p>;
  return (
    <p>
      {up
        ? "Polaris answers this device right now. If it still fails on GitHub, GitHub is probably blocked or cut off on the way."
        : "Polaris doesn't answer this device either: it is probably down, or this device is offline."}
    </p>
  );
}

/** what could not be read, and that the old events are still there */
function Failures({ failures }: { failures: string[] }) {
  const { data, rotary } = useData();
  const names = Object.fromEntries([...data.clubs, ...rotary.clubs].map((c) => [c.id, c.short]));
  if (!failures.length) return <p className="devok">✓ No failures in the last run</p>;
  // a whole club without an answer, or refused (see reason() in polaris_feed.py)
  const cutOff = failures.some((f) => /: (no connection to|the server (refused|stopped))/.test(f));
  const site = data.clubs.find((c) => !c.source)?.url;
  return (
    <div className="devfail">
      {groupFailures(failures, names).map(({ reason, what }) => (
        <p key={reason}>
          <b>{reason}</b>
          {what ? <span>{what}</span> : null}
        </p>
      ))}
      {cutOff && site ? <BlockCheck url={site} /> : null}
      <p>The events from the last good reading stay in the app.</p>
    </div>
  );
}

/** one dot per run, oldest left, newest right */
function Strip({ runs }: { runs: GhRunRow[] }) {
  return (
    <a className="devstrip" href={href("dev", "runs")} aria-label="Run history">
      {[...runs].reverse().map((x) => (
        <i key={x.html_url} className={runLevel(x)} title={`${when(x.created_at)} · ${x.conclusion ?? x.status}`} />
      ))}
    </a>
  );
}

/** the last 30 runs: outcome, what started it, the commit, how long; the run that built this page marked */
function Runs({ run }: { run?: string }) {
  const r = useGh<{ workflow_runs: GhRunRow[] }>(RUNS);
  if (r === null) return <p className="meta">Loading the runs…</p>;
  if (r === "error") return <p className="meta">The runs could not be read from GitHub (offline or rate limit).</p>;
  const runs = r.workflow_runs;
  const h = runHealth(runs);
  return (
    <>
      <p className={cx("devstate", h.level)}>
        <i />
        {h.text}
      </p>
      <Strip runs={runs} />
      <ul className="devrecent">
        {runs.map((x) => {
          const state = x.conclusion ?? x.status;
          const mins = Math.round((Date.parse(x.updated_at) - Date.parse(x.created_at)) / 6e4);
          return (
            <li key={x.html_url} className={cx("devstate", runLevel(x))}>
              <i />
              <a href={x.html_url} target="_blank" rel="noopener">
                {`${state.replace("_", " ")} · ${x.event === "schedule" ? "nightly" : x.event} · ${x.head_sha.slice(0, 7)}` +
                  (x.conclusion ? ` · ${mins} min` : "")}
              </a>
              <small>{when(x.created_at) + (x.html_url === run ? " · this build" : "")}</small>
            </li>
          );
        })}
      </ul>
      <div className="links">
        <Link label="All runs on GitHub" to={ALL_RUNS} />
      </div>
    </>
  );
}

/** the last 20 commits on main: when the app last changed */
function Commits() {
  const r = useGh<GhCommit[]>(COMMITS);
  if (r === null) return <p className="meta">Loading the commits…</p>;
  if (r === "error") return <p className="meta">The commits could not be read from GitHub (offline or rate limit).</p>;
  return (
    <>
      <ul className="devrecent">
        {r.map((c) => (
          <li key={c.sha}>
            <a href={c.html_url} target="_blank" rel="noopener">
              <code>{c.sha.slice(0, 7)}</code> {c.commit.message.split("\n")[0]}
            </a>
            <small>{when(c.commit.author.date)}</small>
          </li>
        ))}
      </ul>
      <div className="links">
        <Link label="All commits on GitHub" to={`${REPO}/commits/main`} />
      </div>
    </>
  );
}

/** "8 h ago"; minutes under an hour, so a deploy shows right away; days past two. Never negative (a pretend date in the past). */
function ago(d: Date): string {
  const min = Math.max(0, Math.round((Date.now() - d.getTime()) / 6e4));
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
/** "11 Nov, 01:58, 8 h ago" */
const stampAgo = (d: Date) => `${fmt.stamp.format(d)}, ${ago(d)}`;
// the app itself: built on every push; the data only when the clubs are read (nightly, or a push of the scraper or the club list)
const APP_BUILT = new Date(__APP_BUILT__);
const appCommit = __APP_COMMIT__ ? `commit ${__APP_COMMIT__}` : "local build";

/** Everything at a glance: one overall state, the app and its data (each with its own age), the run history as dots, and what is
 *  wrong in this build. Details are on the pages. */
/** The runs' history: the strip of runs and its one line. While it loads or can't be read, a note saying so; nothing for a local
 *  build, which has no runs of its own. */
function RunsState({
  runs,
  health,
  fromGh,
  failed,
}: {
  runs: GhRunRow[] | null;
  health: ReturnType<typeof runHealth> | null;
  fromGh: boolean;
  failed: boolean;
}) {
  if (runs && health)
    return (
      <>
        <Strip runs={runs} />
        <p className={cx("devstate", health.level)}>
          <i />
          {health.text}
        </p>
      </>
    );
  if (!fromGh) return null;
  return (
    <p className="meta">
      {failed ? "The runs could not be read from GitHub (offline or rate limit)." : "Loading the runs…"}
    </p>
  );
}

/** one line of the card: light, name, what it is (one line, cut short when long), its age right-aligned where the eye finds it, and
 *  the details small below */
function Light({
  level,
  name,
  what,
  age,
  sub,
}: {
  level: Level;
  name: string;
  what: string;
  age: string;
  sub: string;
}) {
  return (
    <div className={cx("devlight", level)}>
      <i />
      <b>{name}</b>
      <span>{what}</span>
      <time>{age}</time>
      <small>{sub}</small>
    </div>
  );
}

/** Instagram only ever warns: its pictures are an extra, the events are what counts */
function instagramWarnings({ instagram: ig }: Stat): string[] {
  if (ig?.state === "error") return [`Instagram: ${ig.note}`];
  const failed = Object.values(ig?.clubs ?? {}).filter((v) => typeof v === "string").length;
  return failed ? [`Instagram: ${failed} clubs could not be read (see Clubs and layers)`] : [];
}

function Health({ st }: { st: Stat }) {
  const fromGh = !!st.run?.startsWith("https://github.com/"); // a local build has no runs of its own: no request
  const r = useGh<{ workflow_runs: GhRunRow[] }>(fromGh ? RUNS : null);
  const { data } = useData();
  const { at, late } = freshness(data);
  const gen = new Date(data.generated);
  const n = data.events.length;
  const warnings = [...(st.warnings ?? []), ...instagramWarnings(st)];
  const runs = r && r !== "error" ? r.workflow_runs : null;
  const h = runs ? runHealth(runs) : null;
  const c = cardState({
    runs,
    failures: st.failures.length,
    ageHours: (Date.now() - at.getTime()) / 36e5,
    built: st.run,
  });
  const newer = outdated(runs, __APP_COMMIT__);
  // what changed last, app or data: after a push, the one line to look for
  const latest = APP_BUILT > gen ? APP_BUILT : gen;
  return (
    <section className="glass devcard">
      <div className={cx("devhealth", c.all)}>
        <i />
        <b>{HEALTH_TEXT[c.all]}</b>
        <span className="devlast">
          <small>Last update</small>
          <time>{ago(latest)}</time>
        </span>
      </div>
      {newer ? (
        <p className="devstate warn devrunning">
          <i />
          {`A newer version is live (commit ${newer}): this page is older. `}
          <button type="button" className="linkbtn" onClick={reload}>
            Reload
          </button>
        </p>
      ) : null}
      {c.running ? (
        <p className="meta devrunning">
          <a href={c.running.html_url} target="_blank" rel="noopener">
            {`A run started ${ago(new Date(c.running.created_at))} (${c.running.event === "schedule" ? "nightly" : c.running.event}, ${c.running.head_sha.slice(0, 7)})`}
          </a>
        </p>
      ) : null}
      <div className="devlights">
        <Light
          level={c.app}
          name="App"
          what={`version ${version}`}
          age={ago(APP_BUILT)}
          sub={`${fmt.stamp.format(APP_BUILT)} · ${appCommit}`}
        />
        <Light
          level={c.data}
          name="Data"
          what={`${n} events`}
          age={ago(at)}
          sub={`${fmt.stamp.format(at)} · ${late.length ? `last try ${fmt.stamp.format(gen)} · ` : ""}${st.commit ? `run of commit ${st.commit}` : "local run"}`}
        />
      </div>
      <RunsState runs={runs} health={h} fromGh={fromGh} failed={r === "error"} />
      <Failures failures={st.failures} />
      {/* a run that worked but looks suspicious (layout changes, lists gone empty); no line when there are none */}
      {warnings.map((w, i) => (
        <p key={i} className="devstate warn">
          <i />
          {w}
        </p>
      ))}
      <p className="meta">
        {`Next nightly run about ${fmt.stamp.format(nextRun())}` +
          (devFlag("Date") ? " · a pretend date is on, so ages here are shifted" : "")}
      </p>
    </section>
  );
}

/** the build this page came from: its run's steps, the layers, the counts and the raw files */
function Build({ st, own, up, rot }: { st: Stat; own: Event[]; up: Event[]; rot: Event[] }) {
  const { data } = useData();
  const gen = new Date(data.generated);
  const insta = data.clubs.filter((c) => (c.instagram || []).length).length;
  return (
    <>
      {/* the version is package.json's at build time */}
      <p className="meta">{`App version ${version} · ${import.meta.env.MODE} build · built ${stampAgo(APP_BUILT)} · ${appCommit}.`}</p>
      <p className="meta">
        {`The events were read ${stampAgo(gen)}` +
          (st.commit ? ` by the run of commit ${st.commit}` : "") +
          "; the run below is that one. The clubs are read every night (GitHub often starts it hours late) and on a push of the scraper or the club list; a push of the app alone reuses the last events."}
      </p>
      {st.run?.startsWith("https://github.com/") ? <Run url={st.run} /> : null}
      <Instagram st={st} insta={insta} />
      {/* news and projects that could not be fetched: the last list stays, the run stays green */}
      {st.notes ? <Fold title="Side lists not updated" items={st.notes.map((n) => <span key={n}>{n}</span>)} /> : null}
      <div className="facts devfacts">
        <Count label="upcoming" n={up.length} />
        <Count label="in the app" n={own.length} />
        <Count label="international" n={own.filter((e) => e.clubs.includes("international")).length} />
        <Count label="Rotary layer" n={rot.length} />
        <Count label="members only" n={own.filter((e) => e.members).length} />
        <Count label="cancelled" n={own.filter((e) => e.cancelled).length} />
      </div>
      <div className="links">
        <Link label="Releases" to={`${REPO}/releases`} />
        <Link label="status.json" to="status.json" />
        <Link label="events.json" to="events.json" />
        <Link label="Map" to={href("map")} />
      </div>
    </>
  );
}

/** an Off / On control for a preview switch; reads the key itself, not devFlag(), so it shows what is stored */
/** Sets a preview switch and reloads. The switches only count while developer mode is on (lib/dev), and this screen also opens
 *  without it (#/dev typed in, or after an app reset): turning one on turns developer mode on, or it would silently do nothing. */
function preview<K extends PreviewKey | "rac.devDate" | "rac.devScheme">(k: K, v: StoreKeys[K]): void {
  store.set(k, v);
  if (v) store.set("rac.dev", true);
  reload();
}

function Switch({ k }: { k: PreviewKey }) {
  const on = store.get("rac.dev", false) && !!store.get(k, false); // what is in effect, not what is stored
  const pick = (v: boolean) => preview(k, v);
  return (
    <div className="seg">
      <button type="button" aria-pressed={!on} onClick={() => pick(false)}>
        Off
      </button>
      <button type="button" aria-pressed={on} onClick={() => pick(true)}>
        On
      </button>
    </div>
  );
}

/** plays it right here, whatever the date and page; says why when the device setting keeps it away */
const playEgg = (k: "aug1" | "zibele") =>
  matchMedia("(prefers-reduced-motion: reduce)").matches
    ? toast("Reduce motion is on on this device, so it is skipped")
    : playFestive(k);

function Preview() {
  const day = devFlag("Date") || ""; // what is in effect: nothing while developer mode is off
  const setDay = (v: string) => preview("rac.devDate", v);
  const [hat, setHat] = useState(false);
  const [bingo, setBingo] = useState(false);
  const guideAgain = () => {
    localStorage.removeItem("rac.guideSeen");
    toast("Done: it is back on Home");
  };
  return (
    <>
      <Row label="See the app as a guest">
        <Switch k="rac.devGuest" />
      </Row>
      <Row label="Mark three events as new">
        <Switch k="rac.devNew" />
      </Row>
      <Row label="Show the old-data banner">
        <Switch k="rac.devStale" />
      </Row>
      <Row label="Pretend today is">
        <div className="tools">
          <input type="date" defaultValue={day} aria-label="Pretend date" onChange={(e) => setDay(e.target.value)} />
          {day ? <Btn label="Real date" onClick={() => setDay("")} /> : null}
        </div>
      </Row>
      <Row label="Play an Easter egg">
        <div className="tools">
          <Btn label="1 August" onClick={() => playEgg("aug1")} />
          <Btn label="Zibelemärit" onClick={() => playEgg("zibele")} />
          <Link label="Gotthard bunker" to="#/map?bunker" />
          <Btn label="Sorting hat" onClick={() => setHat(true)} />
          {hat && <Sorting onClose={() => setHat(false)} />}
          <Btn label="Event bingo" onClick={() => setBingo(true)} />
          {bingo && <Bingo onClose={() => setBingo(false)} />}
          <Btn label="Idle clicker" onClick={() => dispatchEvent(new Event(OATH))} />
        </div>
      </Row>
      <Row label="Year in review">
        <div className="tools">
          <Link label={racYearLabel(racYear() - 1)} to={href("review")} />
          <Link label={racYearLabel(racYear()) + " so far"} to={href("review", null, "y=" + racYear())} />
        </div>
      </Row>
      <Row label="Home's line today">
        <span className="meta">{dayLine().text}</span>
      </Row>
      <p className="meta">
        A "did you know" a day; a line of its own on 23 Feb, 13 Mar, 19 Apr, 4 May, 1 Jul, 1 Aug, 29 Sep, 24 Oct, 5 Nov
        and the fourth Monday of November, and the theme of the Rotary month on the first of most months. Set the
        pretend date above to see one.
      </p>
      <p className="meta">Home offers the year in review from 1 to 14 July (set the pretend date above).</p>
      <p className="meta">
        By date they play once per page load: the firework on Home on 1 August, the confetti on the Bern club page on
        the fourth Monday of November (2026-11-23). Never with "reduce motion" on.
      </p>
      <p className="meta">
        As a guest your clubs are hidden, not deleted, and club changes are not saved meanwhile. The Dev button in the
        top bar stays lit while a switch is on.
      </p>
      <div className="links">
        <Link label="Run the welcome steps" to="./?welcome" />
        <Btn label="Show the New-in-the-club card again" onClick={guideAgain} />
      </div>
    </>
  );
}

// edited in a text box, not prompt(): a prompt cuts a long value (a game's save) short, which then is no JSON
function StoredKey({ k }: { k: string }) {
  const [text, setText] = useState<string | null>(null);
  const save = () => {
    try {
      JSON.parse(text ?? "");
    } catch (e) {
      alert(`Not valid JSON, nothing changed: ${(e as Error).message}`);
      return;
    }
    localStorage.setItem(k, text ?? "");
    reload();
  };
  const del = () => {
    if (!confirm("Delete " + k + "?")) return;
    localStorage.removeItem(k);
    reload();
  };
  return (
    <div className="devkey">
      <code>{k}</code>
      <span>{localStorage.getItem(k)}</span>
      <Btn label="Edit" onClick={() => setText(localStorage.getItem(k) ?? "")} />
      <Btn label="Delete" onClick={del} />
      {text !== null && (
        <div className="devedit">
          <textarea aria-label={k} value={text} spellCheck={false} onChange={(e) => setText(e.target.value)} />
          <Btn label="Save" onClick={save} />
          <Btn label="Cancel" onClick={() => setText(null)} />
        </div>
      )}
    </div>
  );
}

function DeviceInfo({ dev }: { dev: Device }) {
  const { reg, names, cached, keys } = dev;
  const installed =
    matchMedia("(display-mode: standalone)").matches || !!(navigator as { standalone?: boolean }).standalone;
  const update = async () => {
    if (reg) await reg.update();
    for (const n of names) await caches.delete(n);
    reload();
  };
  const unregister = async () => {
    if (reg) await reg.unregister();
    reload();
  };
  const clearAll = async () => {
    if (
      !confirm(
        "Delete your clubs, saved events and every other setting of this app on this device? Developer mode stays on.",
      )
    )
      return;
    for (const k of keys) if (k !== "rac.dev" && k !== "rac.devUnlocked") localStorage.removeItem(k);
    for (const n of names) await caches.delete(n);
    reload();
  };
  const swState = reg?.active ? "active" : "registered";
  return (
    <>
      <p className="meta">{`Service worker: ${reg ? swState : "none"} · cache: ${cached} files · installed app: ${installed ? "yes" : "no"} · online: ${navigator.onLine ? "yes" : "no"} · device language: ${navigator.language}`}</p>
      <p className="meta devua">{navigator.userAgent}</p>
      <div className="links">
        <Btn label="Check for an update" onClick={update} />
        <Btn label="Unregister service worker" onClick={unregister} />
        <Btn label="Clear all app data" onClick={clearAll} />
      </div>
      <h3>{`Stored on this device (${keys.length})`}</h3>
      {keys.map((k) => (
        <StoredKey key={k} k={k} />
      ))}
    </>
  );
}

/** keys of English (and one level of sub-keys) that a language lacks; the types make this rare, the JSON-ish data can still miss */
/** the keys of English, and of its nested groups, that one language lacks: "de: key", "de: group.key" */
function missingIn(l: "de" | "fr" | "it"): string[] {
  const dict = I18N[l] as Record<string, unknown>;
  return Object.entries(I18N.en).flatMap(([k, v]) => {
    if (!(k in dict)) return [`${l}: ${k}`];
    if (!v || typeof v !== "object" || Array.isArray(v)) return [];
    return Object.keys(v)
      .filter((sub) => !(sub in (dict[k] as object)))
      .map((sub) => `${l}: ${k}.${sub}`);
  });
}
const missingTexts = (): string[] => (["de", "fr", "it"] as const).flatMap(missingIn);

/** what a club could fix on Polaris, and texts that are missing in a language */
function Checks({ own, up }: { own: Event[]; up: Event[] }) {
  const D = useData();
  const { data } = D;
  const ev = (e: Event) => (
    <a
      key={e.id}
      href={href("event", e.id)}
    >{`${fmt.dms.format(new Date(e.start))} · ${club(D, e.clubs[0] ?? "").short} · ${e.title}`}</a>
  );
  const lastOf = (c: Club) => own.filter((e) => e.clubs.includes(c.id)).at(-1);
  const quiet = data.clubs.filter((c) => !c.source).filter((c) => !up.some((e) => e.clubs.includes(c.id)));
  const quietLine = (c: Club) => {
    const last = lastOf(c);
    return (
      <a key={c.id} href={href("club", c.id)}>
        {c.name + (last ? " · last: " + fmt.date.format(new Date(last.start)) : " · never had one here")}
      </a>
    );
  };
  return (
    <>
      <Fold title="Upcoming events without a place" items={up.filter((e) => !e.location).map(ev)} />
      <Fold
        title="Upcoming events with a place the map can't find"
        items={up.filter((e) => e.location && !e.coords).map(ev)}
      />
      <Fold title="Upcoming events without a picture" items={up.filter((e) => !e.image).map(ev)} />
      <Fold
        title="Upcoming events without a description"
        items={up.filter((e) => !e.description && !e.members).map(ev)}
      />
      <Fold title="Clubs with no upcoming event" items={quiet.map(quietLine)} />
      <Fold title="Texts missing in a language" items={missingTexts().map((m) => <span key={m}>{m}</span>)} />
    </>
  );
}

/** upcoming events per club id, the Rotary districts included */
function upcomingBy(own: Event[], rot: Event[]): Record<string, number> {
  const upBy: Record<string, number> = {};
  for (const e of [...own, ...rot]) if (!isPast(e)) for (const c of e.clubs) upBy[c] = (upBy[c] || 0) + 1;
  return upBy;
}

/** one line per club, the Rotary districts included whether or not their layer is switched on */
function Clubs({ st, own, rot, rotClubs }: { st: Stat; own: Event[]; rot: Event[]; rotClubs: Club[] }) {
  const { data } = useData();
  const upBy = upcomingBy(own, rot);
  const all = [...data.clubs.filter((c) => c.source !== "rotary"), ...rotClubs];
  const line = (c: Club) => {
    const s: Partial<Status["clubs"][string]> = st.clubs[c.id] || {};
    const unreadable = st.unreadable?.[c.id]; // agenda items whose date the feed could not read
    const ig = st.instagram?.clubs[c.id]; // only for clubs with an Instagram link, while the layer ran
    const insta = typeof ig === "number" ? ` · ${ig} Instagram posts` : ` · Instagram: ${ig}`; // a count, or why it failed
    return (
      (c.synced ? `read ${ago(new Date(c.synced))} · ` : "") +
      `${upBy[c.id] || 0} upcoming · ${s.events ?? "?"} in history` +
      (s.cancelled ? ` · ${s.cancelled} cancelled` : "") +
      (s.without_detail ? ` · ${s.without_detail} without details` : "") +
      (unreadable ? ` · ${unreadable} with no readable date` : "") +
      (ig == null ? "" : insta)
    );
  };
  return (
    <>
      {all.map((c) => (
        <div key={c.id} className="devclub">
          <Chip c={c} />
          <span>{line(c)}</span>
          <a href={c.id + ".ics"}>.ics</a>
        </div>
      ))}
    </>
  );
}

/** Every calendar feed with its upcoming count: all clubs (Rotaract only, like all.ics), then one per club by district, the
 *  international pseudo-club and the Rotary districts (listed whether or not their layer is on). The public Subscribe screen only
 *  offers the personal ones. */
function Feeds({ own, up, rot, rotClubs }: { own: Event[]; up: Event[]; rot: Event[]; rotClubs: Club[] }) {
  const { data } = useData();
  const upBy = upcomingBy(own, rot);
  const group = (name: string, clubs: Club[]) =>
    clubs.length
      ? [<h3 key={name}>{name}</h3>, ...clubs.map((c) => <FeedRow key={c.id} c={c} link count={upBy[c.id] || 0} />)]
      : null;
  const inDistrict = (d: string) =>
    data.clubs.filter((c) => c.district === d && !c.source).sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="feeds">
      <FeedRow name={t("sp_all_feed")} count={up.length} />
      {DISTRICT_IDS.map((d) => group(t(DISTRICTS[d].key), inDistrict(d)))}
      {group(t("national"), inDistrict(""))}
      {group(
        tx("intl").h,
        data.clubs.filter((c) => c.source === "international"),
      )}
      {group(t("rotary_feeds"), rotClubs)}
    </div>
  );
}

/** On a phone, which way of opening Google's and Outlook's "add this calendar" page stays in the browser instead of landing in the
 *  calendar app? Tap each on the phone in question; the flow uses the one marked "in use" (components/Subscribe.tsx, static/go.html). */
function LinkLab() {
  const { webcal } = feedUrls("all.ics");
  const g = "https://calendar.google.com/calendar/r?cid=" + encodeURIComponent(webcal);
  const o = `https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(webcal)}&name=Rotaract`;
  const intent = (u: string) =>
    `intent://${u.replace(/^https:\/\//, "")}#Intent;scheme=https;package=com.android.chrome;end`;
  const u = new URL(g);
  return (
    <>
      <p className="meta">
        Tap each on your phone and note where it lands: in the browser (good) or in the calendar app (bad).
      </p>
      <div className="links">
        <Link label="1 · Google: plain link" to={g} />
        <a className="linkbtn" href={goUrl(g)} target="_blank" rel="noopener">
          2 · Google: helper page (in use)
        </a>
        <form method="get" action={u.origin + u.pathname} target="_blank">
          <input type="hidden" name="cid" value={u.searchParams.get("cid") ?? ""} />
          <button type="submit" className="linkbtn">
            3 · Google: form you submit
          </button>
        </form>
        <a className="linkbtn" href={intent(g)}>
          4 · Google: Chrome intent
        </a>
        <Btn
          label="5 · Google: by script, 6 s after the tap"
          onClick={() =>
            setTimeout(() => {
              location.href = g;
            }, 6000)
          }
        />
        <Link label="6 · Outlook: plain link" to={o} />
        <a className="linkbtn" href={goUrl(o)} target="_blank" rel="noopener">
          7 · Outlook: helper page (in use)
        </a>
      </div>
      {/* Samsung Internet keeps a plain link to its own installed app; the install step sends Samsung users to Chrome (lib/install) */}
      <h3>This app in Chrome</h3>
      <p className="meta">
        In Samsung Internet, with the app installed from Chrome: does Chrome open the app, or only the website? I is the
        link the install step uses; its way back (no Chrome) is marked so it doesn't hide the Chrome offer here.
      </p>
      <div className="links">
        <a className="linkbtn" href={chromeIntent()}>
          H · This site in Chrome
        </a>
        <a className="linkbtn" href={chromeIntent(appUrl() + "?nochrome-test#/dev/links")}>
          I · The same, back here without Chrome
        </a>
      </div>
      <p className="meta devua">{navigator.userAgent}</p>
    </>
  );
}

/** What this browser can tell about the app and where it runs, as label and value. Chrome reports its own installed app
 *  (getInstalledRelatedApps) only when the manifest lists itself under related_applications, with exactly the address the page
 *  names, and the installed app was built from a manifest at that same address (chrome://webapks shows it). */
async function appReport(): Promise<[string, string][]> {
  const yn = (b: boolean) => (b ? "yes" : "no");
  const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.href ?? "";
  let m: { scope?: string; related_applications?: { platform?: string; url?: string }[] } = {};
  const loaded = !link
    ? "no manifest named"
    : await fetch(link, { cache: "no-cache" })
        .then((r) => r.json())
        .then((j) => {
          m = j as typeof m;
          return "yes";
        })
        .catch((e: unknown) => "error: " + String(e));
  const related = (m.related_applications ?? []).map((r) => ({
    platform: r.platform ?? "?",
    url: r.url ? new URL(r.url, link).href : "",
  }));
  const scope = new URL(m.scope ?? ".", link || location.href).href;
  const get = (navigator as { getInstalledRelatedApps?: () => Promise<unknown[]> }).getInstalledRelatedApps;
  const seen = !get
    ? "this browser can't tell"
    : await get
        .call(navigator)
        .then((apps) => (apps.length ? JSON.stringify(apps) : "none"))
        .catch((e: unknown) => "error: " + String(e));
  return [
    ["Browser", browserName(navigator.userAgent)],
    ["Running as", standalone() ? "the installed app" : "a browser tab"],
    ["Top-level page / secure", `${yn(window.top === window)} / ${yn(isSecureContext)}`],
    ["Page", location.href],
    ["Manifest the page names", link || "none"],
    ["Manifest loaded", loaded],
    ["Related apps in it", related.map((r) => `${r.platform}: ${r.url || "no address"}`).join("; ") || "none"],
    ["Lists itself, same address", yn(related.some((r) => r.platform === "webapp" && r.url === link))],
    ["Scope", scope],
    ["Page inside the scope", yn(location.href.startsWith(scope))],
    ["Installed app seen by the browser", seen],
    // Chrome and Samsung Internet hold the prompt back once they know their own app is there
    ["Install prompt offered", yn(!!getInstallPrompt())],
    ["Installed from this tab", installState() ?? "no"],
    ["Service worker in charge", yn(!!navigator.serviceWorker?.controller)],
    ["Marked as having no Chrome", yn(store.get("rac.noChrome", false))],
  ];
}

/** What opens the installed app from inside the browser, and what the browser knows about it. A link from another app opens it
 *  (Android hands the address over); a link inside the browser to its own site stays in the tab. Read from Chromium's source: an
 *  intent leaves the tab, and Chrome opens an app it installed itself when that app is the only one answering; with a second
 *  app answering (one from Samsung Internet too) Android asks. Naming the app's package should leave one. Untested: R, S, T. */
function AppCheck() {
  const [rows, setRows] = useState<[string, string][]>([]);
  const [pkg, setPkg] = useState(() => store.get("rac.devPkg", ""));
  useEffect(() => {
    // a moment later: the install prompt arrives after the page has loaded
    const id = setTimeout(() => void appReport().then(setRows), 1500);
    return () => clearTimeout(id);
  }, []);
  const name = (v: string) => {
    const clean = v.replace(/[^\w.]/g, "");
    setPkg(clean);
    if (clean) store.set("rac.devPkg", clean);
    else store.remove("rac.devPkg");
  };
  const report = () =>
    navigator.clipboard
      .writeText(
        [
          ...rows.map(([k, v]) => `${k}: ${v}`),
          `Package: ${pkg || "not given"}`,
          `User agent: ${navigator.userAgent}`,
        ].join("\n"),
      )
      .then(() => toast("Report copied"));
  const site = location.host + location.pathname.replace(/[^/]*$/, "");
  const view = "action=android.intent.action.VIEW;category=android.intent.category.BROWSABLE;";
  const back = `S.browser_fallback_url=${encodeURIComponent(appUrl() + "?noapp-test#/dev/app")};`;
  const direct = `S.browser_fallback_url=${encodeURIComponent(appUrl())};`;
  return (
    <>
      <p className="meta">
        Open this in the browser tab, not in the app, once per browser and per way the app was installed. "Checking"
        takes a moment.
      </p>
      <dl className="devdark">
        {rows.length ? (
          rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))
        ) : (
          <div>
            <dt>Checking…</dt>
            <dd />
          </div>
        )}
      </dl>
      <div className="links">
        <Btn label="Copy report" onClick={() => void report()} />
      </div>
      <h3>The app's package</h3>
      <p className="meta">
        An app Chrome installed: type chrome://webapks into Chrome's address bar. Its "Manifest URL" must be the
        manifest named above, letter for letter, or Chrome doesn't see the app (then: uninstall, install again). Its
        "Package name" (org.chromium.webapk…) goes here. An app Samsung Internet installed: with the phone on a
        computer, adb shell pm list packages | grep -i webapk.
      </p>
      <Row label="Package">
        <input
          type="text"
          value={pkg}
          placeholder="org.chromium.webapk…"
          aria-label="Package name of the installed app"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => name(e.target.value)}
        />
      </Row>
      <h3>Open the installed app</h3>
      <p className="meta">
        Tap each, in Chrome and in Samsung Internet, and note: the app opens, a choice of apps, the page reloads, or the
        Play Store. P is the link Settings uses. R and S need the package above. T names nothing that exists, so the
        browser falls back to this site's address, which Chrome may hand to the app.
      </p>
      <div className="links">
        <a className="linkbtn" href={`intent://${site}#Intent;scheme=https;end`}>
          P · Open the app (no browser named, in use)
        </a>
        <a className="linkbtn" href={`intent://${site}#Intent;scheme=https;${view}end`}>
          Q · The same, action and category named
        </a>
        {pkg ? (
          <>
            <a className="linkbtn" href={`intent://${site}#Intent;scheme=https;package=${pkg};end`}>
              R · The app's package named
            </a>
            <a className="linkbtn" href={`intent://${site}#Intent;scheme=https;package=${pkg};${back}end`}>
              S · The same, back here without the app
            </a>
          </>
        ) : (
          <p className="meta">R and S: give the package first.</p>
        )}
        <a className="linkbtn" href={`intent://open#Intent;scheme=rac-nothing;${direct}end`}>
          T · Nothing that exists, fallback to this site
        </a>
      </div>
      <p className="meta devua">{navigator.userAgent}</p>
    </>
  );
}

// what the dark mode check can declare instead of the app's own "only light" / "only dark"; index.html applies it at load
const SCHEMES: [string, string][] = [
  ["", "The app's own (only light / only dark)"],
  ["light dark", "light dark"],
  ["dark", "dark"],
  ["only dark", "only dark"],
  ["light", "light"],
  ["normal", "Nothing at all"],
];
/** the browser and its version, from the user agent; the order matters (Samsung's and Edge's also say Chrome, Chrome's says Safari) */
export function browserName(ua: string): string {
  for (const [re, name] of [
    [/SamsungBrowser\/([\d.]+)/, "Samsung Internet"],
    [/EdgA?\/([\d.]+)/, "Edge"],
    [/Firefox\/([\d.]+)/, "Firefox"],
    [/CriOS\/([\d.]+)/, "Chrome (iOS)"],
    [/Chrome\/([\d.]+)/, "Chrome"],
    [/Version\/([\d.]+).*Safari/, "Safari"],
  ] as const) {
    const m = re.exec(ua);
    if (m) return `${name} ${m[1]}`;
  }
  return "unknown";
}
/** the colour the browser gives the system colour "canvas" under a scheme: dark under "light" means it darkens pages by force */
function canvasUnder(scheme: string): string {
  const p = document.body.appendChild(document.createElement("div"));
  p.style.cssText = `display:none;background-color:canvas;color-scheme:${scheme}`;
  const c = getComputedStyle(p).backgroundColor;
  p.remove();
  return c;
}
const media = (q: string) => matchMedia(q).matches;
/** what a page can learn about dark mode in this browser, as label and value */
function darkReport(): [string, string][] {
  const html = document.documentElement;
  const dev = store.get("rac.dev", false);
  let reports = "no preference";
  if (media("(prefers-color-scheme: dark)")) reports = "dark";
  else if (media("(prefers-color-scheme: light)")) reports = "light";
  return [
    ["Browser", browserName(navigator.userAgent)],
    ["Reports to the page", reports],
    ["Forced darkening found at start", "forcedDark" in html.dataset ? "yes" : "no"],
    ...(["light", "dark", "normal"] as const).map((k): [string, string] => [`"canvas" under ${k}`, canvasUnder(k)]),
    ["Theme in use", html.dataset.theme ?? "?"],
    ["Theme chosen in Settings", store.get("rac.theme", "none")],
    [
      "Declared in the page (meta)",
      document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')?.content ?? "nothing",
    ],
    ["Declared in the styles", getComputedStyle(html).colorScheme],
    ["prefers-color-scheme rule added", dev && store.get("rac.devSchemeRule", false) ? "yes" : "no"],
    [
      "Forced colours / more contrast",
      `${media("(forced-colors: active)") ? "on" : "off"} / ${media("(prefers-contrast: more)") ? "on" : "off"}`,
    ],
  ];
}
// the dark theme's top bar, behind the white logo samples: forced darkening turned the logo there black (Samsung Internet)
const DARK_BG = "#17151c";
/** the logo as a shape filled with a background colour: colours of boxes are darkened, maybe not this one */
function MaskLogo() {
  const m = 'url("rotaract.svg") center / contain no-repeat';
  return (
    <i style={{ background: DARK_BG }}>
      <b style={{ width: "80%", height: 40, background: "#fff", mask: m, WebkitMask: m }} />
    </i>
  );
}
/** the logo's own drawing in the page, filled with the text colour: text colours are kept light, maybe this one too */
function InlineLogo() {
  const [svg, setSvg] = useState("");
  useEffect(() => {
    fetch("rotaract.svg")
      .then((r) => r.text())
      .then((x) =>
        setSvg(x.replaceAll("#c10042", "currentColor").replace("<svg ", '<svg style="height:40px;max-width:80%" ')),
      )
      .catch(() => {});
  }, []);
  return <i style={{ background: DARK_BG, color: "#fff" }} dangerouslySetInnerHTML={{ __html: svg }} />;
}
/** the white logo turned into a picture (PNG) here: photos are left alone, maybe this one too */
function PngLogo() {
  return <AsPicture src="rotaract.svg" bg={DARK_BG} filter="brightness(0) invert(1)" />;
}
/** a drawing (SVG) turned into a picture (PNG) here, on a background: whether forced darkening leaves pictures alone */
function AsPicture({ src: from, bg, filter = "none" }: { src: string; bg: string; filter?: string }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth * 2 || 470;
      c.height = img.naturalHeight * 2 || 150;
      const g = c.getContext("2d");
      if (!g) return;
      g.filter = filter;
      g.drawImage(img, 0, 0, c.width, c.height);
      setSrc(c.toDataURL("image/png"));
    };
    img.src = from;
  }, [from, filter]);
  return <i style={{ background: bg }}>{src && <img src={src} alt="" />}</i>;
}
// what the samples should look like: whatever the browser paints differently, it changed
const SAMPLES: [label: string, look: ReactNode][] = [
  ["white", <i key="w" style={{ background: "#fff" }} />],
  ["black", <i key="b" style={{ background: "#000" }} />],
  ["cranberry", <i key="c" style={{ background: "#d41367" }} />],
  ["dark theme's card", <i key="d" style={{ background: "#211e28" }} />],
  [
    "black text on white",
    <i key="t" style={{ background: "#fff", color: "#000" }}>
      Aa
    </i>,
  ],
  [
    "logo on white",
    <i key="l" style={{ background: "#fff" }}>
      <img src="rotaract.svg" alt="" />
    </i>,
  ],
  [
    "crest on white",
    <i key="r" style={{ background: "#fff" }}>
      <img src="crests/luzern.svg" alt="" />
    </i>,
  ],
  ["crest as picture", <AsPicture key="rp" src="crests/luzern.svg" bg="#fff" />],
  ["crest on dark", <AsPicture key="rd" src="crests/luzern.svg" bg={DARK_BG} />],
  [
    "white logo, filter (in use)",
    <i key="lf" style={{ background: DARK_BG }}>
      <img src="rotaract.svg" alt="" style={{ filter: "brightness(0) invert(1)" }} />
    </i>,
  ],
  ["white logo, mask", <MaskLogo key="lm" />],
  ["white logo, inline", <InlineLogo key="li" />],
  ["white logo, picture", <PngLogo key="lp" />],
  [
    "logo on dark",
    <i key="ld" style={{ background: DARK_BG }}>
      <img src="rotaract.svg" alt="" />
    </i>,
  ],
];

/** Why does a browser that darkens websites (Samsung Internet's "dark sites") still darken the app? What it tells a page, what it
 *  paints over known colours, and switches that declare dark mode support in other ways. Each switch reloads: browsers decide at load. */
function DarkCheck() {
  const rows = darkReport();
  const dev = store.get("rac.dev", false);
  const scheme = dev ? store.get("rac.devScheme", "") : "";
  const chosen = store.get("rac.theme", "");
  const theme = (v: "light" | "dark" | "") => {
    if (v) store.set("rac.theme", v);
    else store.remove("rac.theme");
    reload();
  };
  const report = () =>
    navigator.clipboard
      .writeText([...rows.map(([k, v]) => `${k}: ${v}`), `User agent: ${navigator.userAgent}`].join("\n"))
      .then(() => toast("Report copied"));
  return (
    <>
      <p className="meta">
        Open this with the browser's dark mode for websites on and off, in the app's light and dark theme. Note which
        samples look different from their label, then try the declarations below.
      </p>
      <dl className="devdark">
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <h3>Painted</h3>
      <ul className="devsamples">
        {SAMPLES.map(([label, look]) => (
          <li key={label}>
            {look}
            <span>{label}</span>
          </li>
        ))}
      </ul>
      <h3>Try</h3>
      <Row label="App theme">
        <div className="seg">
          {(["light", "dark", ""] as const).map((v) => (
            <button key={v || "auto"} type="button" aria-pressed={chosen === v} onClick={() => theme(v)}>
              {v ? v[0]!.toUpperCase() + v.slice(1) : "Not chosen"}
            </button>
          ))}
        </div>
      </Row>
      <Row label="Declare">
        <select
          className="lang"
          value={scheme}
          aria-label="Declare a colour scheme"
          onChange={(ev) => preview("rac.devScheme", ev.target.value)}
        >
          {SCHEMES.map(([v, label]) => (
            <option key={v || "app"} value={v}>
              {label}
            </option>
          ))}
        </select>
      </Row>
      <Row label="Add a prefers-color-scheme rule">
        <Switch k="rac.devSchemeRule" />
      </Row>
      <div className="links">
        <Btn label="Copy report" onClick={() => void report()} />
      </div>
      <p className="meta devua">{navigator.userAgent}</p>
    </>
  );
}

// the pages under #/dev/<id>: title, one line for the overview's card, icon
const PAGES = {
  runs: ["Runs", "Every build of the last weeks, green or not", "refresh"],
  commits: ["Commits", "What changed in the app, and when", "book"],
  build: ["This build", "Its run's steps, layers, counts and files", "info"],
  links: ["Link lab", "Which calendar link stays in the browser on a phone", "ext"],
  app: ["Installed app", "What this browser knows about the app, and links that may open it", "phone"],
  dark: ["Dark mode check", "What this browser tells a page and paints in dark mode", "moon"],
  preview: ["Preview on this device", "Guest view, new marks, a pretend date", "phone"],
  device: ["This device", "Service worker, cache and stored settings", "laptop"],
  checks: ["Content checks", "What clubs could fix on Polaris", "alert"],
  clubs: ["Clubs and layers", "One line per club and district", "wheel"],
  feeds: ["Calendar feeds", "Every feed, per club and district", "calendar"],
} as const satisfies Record<string, [string, string, IconName]>;
type PageId = keyof typeof PAGES;

export default function Dev({ route }: ScreenProps) {
  const D = useData();
  const st = useStatus();
  const [dev, setDev] = useState<Device | null>(null);
  useEffect(() => {
    readDevice().then(setDev);
  }, []);
  const own = D.data.events.filter((e) => e.layer !== "rotary");
  const up = own.filter((e) => !isPast(e));
  const rot = D.rotary;
  const id = route.params.id in PAGES ? (route.params.id as PageId) : null;
  // the page fills once status.json (and the device) are in, so nothing jumps
  const ready = st && dev;
  if (id) {
    const body = !ready
      ? null
      : {
          runs: () => <Runs run={st.run} />,
          commits: () => <Commits />,
          build: () => <Build st={st} own={own} up={up} rot={rot.events} />,
          links: () => <LinkLab />,
          app: () => <AppCheck />,
          dark: () => <DarkCheck />,
          preview: () => <Preview />,
          device: () => <DeviceInfo dev={dev} />,
          checks: () => (
            <div className="qa">
              <Checks own={own} up={up} />
            </div>
          ),
          clubs: () => (
            <div>
              <Clubs st={st} own={own} rot={rot.events} rotClubs={rot.clubs} />
            </div>
          ),
          feeds: () => <Feeds own={own} up={up} rot={rot.events} rotClubs={rot.clubs} />,
        }[id]();
    return (
      <main className="wrap settings dev">
        <a className="devback" href={href("dev")}>
          ‹ Developer
        </a>
        <h1>{PAGES[id][0]}</h1>
        <section className="glass">{body}</section>
      </main>
    );
  }
  return (
    <main className="wrap settings dev">
      <h1>Developer</h1>
      <p className="lead">For the people who run this app. English only. Everything here affects this device alone.</p>
      {ready ? <Health st={st} /> : null}
      {(Object.entries(PAGES) as [PageId, readonly [string, string, IconName]][]).map(([k, [title, sub, ic]]) => (
        <MoreLink key={k} to={href("dev", k)} title={title} sub={sub} ic={ic} />
      ))}
      <div id="foot">{ready && <Footer source />}</div>
    </main>
  );
}
