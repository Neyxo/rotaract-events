// Settings: clubs, Rotary layer, language, theme, install steps, share link, help links, developer mode.
import { useEffect, useRef, useState } from "react";
import { t, tx } from "../../i18n";
import { setRotary, setSettings, withAlsoToggled, withHome } from "../../lib/data";
import { anyDevFlag } from "../../lib/dev";
import { guessOS } from "../../lib/geo";
import {
  appUrl,
  chromeInstead,
  chromeUrl,
  howKey,
  install,
  openAnyUrl,
  samsung,
  seesInstalledApp,
  standalone,
} from "../../lib/install";
import { IconHint } from "../Onboarding/Onboarding";
import { href } from "../../lib/route";
import { resetAll, setTheme, store } from "../../lib/store";
import type { ScreenProps } from "../../App";
import {
  ClubChips,
  ClubLabel,
  copy,
  Footer,
  Icon,
  LangSelect,
  Popup,
  QrPopup,
  share,
  toast,
  useData,
  useInstallPrompt,
  useInstallState,
  useStored,
  Warn,
} from "../../components";
import { useNav } from "../../router";
import { version } from "../../../../package.json";

/** an Off / On segmented control (Rotary layer, developer mode) */
function OnOff({ id, on, onPick }: { id?: string; on: boolean; onPick: (on: boolean) => void }) {
  return (
    <div className="seg" id={id}>
      <button type="button" aria-pressed={!on} onClick={() => onPick(false)}>
        {t("off")}
      </button>
      <button type="button" aria-pressed={on} onClick={() => onPick(true)}>
        {t("on")}
      </button>
    </div>
  );
}

/** the chosen clubs of a row, or "none" */
function Cur({ ids }: { ids: string[] }) {
  if (!ids.length)
    return (
      <div className="cur">
        <span className="meta">{t("none")}</span>
      </div>
    );
  return (
    <div className="cur">
      {ids.map((c) => (
        <ClubLabel key={c} id={c} />
      ))}
    </div>
  );
}

/** the app is on the phone, seen from a browser tab: Samsung Internet's own app opens from its address-bar icon only, so the arrow to
 *  it; anywhere else the intent (open) */
function Installed({ open }: { open: string | null }) {
  const [hint, setHint] = useState(false);
  return (
    <div id="installBody">
      <p className="meta">{t("inst_have")}</p>
      {samsung() ? (
        <button className="linkbtn primary" type="button" onClick={() => setHint(true)}>
          {t("ob_open")}
        </button>
      ) : (
        open && (
          <a className="linkbtn primary" href={open}>
            {t("ob_open")}
          </a>
        )
      )}
      {hint && <IconHint onClose={() => setHint(false)} />}
    </div>
  );
}

/** installed: a note; the browser's prompt: one button (in Samsung Internet after installing in Chrome); otherwise this phone's
 *  steps (on Android under a link that opens the app in Chrome), with a link to the other devices' steps on This app */
function Install() {
  const state = useInstallState();
  // in a browser tab: the app already on the phone, as far as the browser can tell (Samsung Internet sees the one it installed)
  const [have, setHave] = useState(false);
  useEffect(() => {
    void seesInstalledApp().then(setHave);
  }, []);
  const open = openAnyUrl();
  // running as the app: nothing to install or open; in a tab that just installed it, the way into the app like any tab that sees it
  if (state === "installing" || standalone())
    return (
      <div id="installBody">
        <p className="meta">{t(state === "installing" ? "ob_installing" : "inst_done")}</p>
      </div>
    );
  if (have || state === "installed") return <Installed open={open} />;
  return <Offer open={open} />;
}

/** not installed as far as this browser can tell: the way to install (Samsung Internet: in Chrome first), and the link for an app
 *  Chrome installed, which no browser here can see (the intent opens it from Chrome and Samsung Internet alike) */
function Offer({ open }: { open: string | null }) {
  const prompt = useInstallPrompt();
  const already = open && (
    <a className="meta" href={open}>
      {t("inst_open_have")}
    </a>
  );
  // Samsung Internet: installing in Chrome first, see Onboarding
  const instead = chromeInstead();
  const why = instead && <p className="meta">{t("inst_chrome_why")}</p>;
  if (prompt)
    return (
      <div id="installBody">
        {instead && (
          <a className="linkbtn primary" href={instead}>
            {t("inst_in_chrome")}
          </a>
        )}
        <button className={instead ? "linkbtn" : "linkbtn primary"} type="button" onClick={() => void install()}>
          {instead ? t("inst_here") : t("inst_btn")}
        </button>
        {why}
        {already}
      </div>
    );
  // no install button in this browser: the way to one that has it, and this phone's own steps; other devices' are on This app
  const chrome = chromeUrl() ?? instead;
  return (
    <div id="installBody">
      {chrome && (
        <a className="linkbtn primary" href={chrome}>
          {instead ? t("inst_in_chrome") : t("inst_chrome")}
        </a>
      )}
      {why}
      <ol className="steps">
        {tx(howKey(guessOS())).map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>
      {already}
      <a className="meta" href={href("public") + "#inst"}>
        {t("inst_other_h")}
      </a>
    </div>
  );
}

/** a help row: label and chevron */
function RowLink({
  to,
  k,
  hidden,
}: {
  to: string;
  k: "subscribe_link" | "rerun" | "app_h" | "dev_page";
  hidden?: boolean;
}) {
  return (
    <a className="setrow link" hidden={hidden} href={to}>
      <span>{t(k)}</span>
      <Icon name="back" className="chev" />
    </a>
  );
}

export default function Settings(_props: ScreenProps) {
  const D = useData();
  const { pop, id: navId } = useNav();
  const [picker, setPicker] = useState<"home" | "also" | "reset" | null>(null);
  // anything but "dark" is light, as index.html's inline script reads it
  // nothing chosen yet: the theme index.html started with
  const dark = useStored("rac.theme", document.documentElement.dataset.theme === "dark" ? "dark" : "light") === "dark";
  const rotary = useStored("rac.rotary", false);
  const tips = useStored("rac.tips", false);
  const unlocked = useStored("rac.devUnlocked", false);
  const dev = useStored("rac.dev", false);
  // the preview switches (pretend date, guest) only count while developer mode is on and are read once at start: when switching
  // changes what is in effect, reload, or the guest preview's empty clubs could be saved over the real ones
  const pickDev = (on: boolean) => {
    const before = anyDevFlag();
    store.set("rac.dev", on);
    if (anyDevFlag() !== before) location.reload();
  };
  const devSec = useRef<HTMLElement>(null);
  const taps = useRef<number[]>([]);
  const s = D.settings;

  const pickHome = (id: string) => setSettings(withHome(s, id));
  const pickAlso = (id: string) => setSettings(withAlsoToggled(s, id));
  // Developer mode, like on Android: ten quick taps on the "made by" line unlock the Developer section for good (rac.devUnlocked);
  // its switch (rac.dev) shows the developer link here and in the top bar
  const tap = () => {
    const now = Date.now();
    taps.current = [...taps.current.filter((x) => now - x < 3000), now];
    if (taps.current.length < 10 || store.get("rac.devUnlocked", false)) return;
    store.set("rac.devUnlocked", true);
    store.set("rac.dev", true);
    toast(t("dev_on"));
    requestAnimationFrame(() => devSec.current?.scrollIntoView({ behavior: "smooth", block: "center" })); // once it is shown
  };
  // #/settings#install (the welcome steps link here): jump to the install row, centred, so the sticky top bar doesn't cover its
  // title. After App has scrolled the new screen to the top; back/forward keeps the restored position instead.
  useEffect(() => {
    if (!pop && location.hash.endsWith("#install"))
      document.getElementById("install")?.scrollIntoView({ block: "center" });
  }, [pop, navId]);
  const shareLink = appUrl();
  const [qr, setQr] = useState(false);
  // everything forgotten, the app starts as on a first visit
  const reset = () => {
    resetAll();
    location.replace("./");
  };

  return (
    <main className="wrap settings">
      <h1>{t("settings")}</h1>
      <p className="lead">{t("set_hint")}</p>
      <section className="glass">
        <h2>{t("set_clubs_h")}</h2>
        <button className="setrow link" type="button" onClick={() => setPicker("home")}>
          <span>{t("main_club")}</span>
          <Cur ids={s.home ? [s.home] : []} />
          <Icon name="back" className="chev" />
        </button>
        <button className="setrow link" type="button" onClick={() => setPicker("also")}>
          <span>{t("also_show")}</span>
          <Cur ids={s.also} />
          <Icon name="back" className="chev" />
        </button>
        <div className="setrow">
          <span>{t("rotary_show")}</span>
          <OnOff id="rotarySeg" on={rotary} onPick={setRotary} />
        </div>
        <p className="meta" style={{ margin: 0 }}>
          {t("rotary_hint")}
        </p>
      </section>
      <section className="glass">
        <h2>{t("set_app_h")}</h2>
        <div className="setrow">
          <span>{t("language")}</span>
          <span>
            <LangSelect />
          </span>
        </div>
        <div className="setrow">
          <span>{t("appearance")}</span>
          <div className="seg" id="themeSeg">
            <button type="button" aria-pressed={!dark} onClick={() => setTheme("light")}>
              <Icon name="sun" />
              {t("theme_light")}
            </button>
            <button type="button" aria-pressed={dark} onClick={() => setTheme("dark")}>
              <Icon name="moon" />
              {t("theme_dark")}
            </button>
          </div>
        </div>
        {samsung() && <Warn>{t("theme_samsung")}</Warn>}
        <div className="setrow">
          <span>{t("tips_show")}</span>
          <OnOff id="tipsSeg" on={tips} onPick={(on) => store.set("rac.tips", on)} />
        </div>
        <div className="setrow col" id="install">
          <span>{t("inst_title")}</span>
          <Install />
        </div>
        <div className="setrow col">
          <span>{t("share_title")}</span>
          <div className="linkbox">
            <input type="text" readOnly value={shareLink} aria-label={t("share_title")} />
            <button type="button" onClick={() => void copy(shareLink)}>
              {t("copy")}
            </button>
          </div>
          <button
            className="linkbtn primary"
            type="button"
            onClick={() => void share({ title: "Rotaract Events", text: t("share_text"), url: shareLink })}
          >
            <Icon name="share" />
            {t("share_send")}
          </button>
          {/* to show to the people next to you, without having their number */}
          <button className="linkbtn" type="button" onClick={() => setQr(true)}>
            <Icon name="qr" />
            {t("qr_show")}
          </button>
          {qr && <QrPopup title="Rotaract Events" url={shareLink} onClose={() => setQr(false)} />}
        </div>
      </section>
      <section className="glass">
        <h2>{t("set_help_h")}</h2>
        <RowLink to={href("subscribe")} k="subscribe_link" />
        <RowLink to="./?welcome" k="rerun" />
        <RowLink to={href("public")} k="app_h" />
        <button className="setrow link danger" type="button" onClick={() => setPicker("reset")}>
          <span>{t("reset")}</span>
          <Icon name="back" className="chev" />
        </button>
      </section>
      <section className="glass" id="devSec" hidden={!unlocked} ref={devSec}>
        <h2>{t("dev_h")}</h2>
        <div className="setrow">
          <span>{t("dev_mode")}</span>
          <OnOff on={dev} onPick={pickDev} />
        </div>
        <RowLink to={href("dev")} k="dev_page" hidden={!dev} />
      </section>
      <div id="foot">
        <Footer onClick={tap} />
        <p className="meta">{`v${version}`}</p>
      </div>
      {picker === "home" && (
        <Popup title={t("pick_main")} onClose={() => setPicker(null)}>
          <ClubChips single selected={s.home} onPick={pickHome} />
        </Popup>
      )}
      {picker === "also" && (
        <Popup title={t("pick_also")} onClose={() => setPicker(null)}>
          <ClubChips selected={new Set(s.also)} exclude={[s.home]} onPick={pickAlso} />
        </Popup>
      )}
      {picker === "reset" && (
        <Popup
          title={t("reset")}
          onClose={() => setPicker(null)}
          action={
            <button className="linkbtn primary danger" type="button" onClick={reset}>
              {t("reset_yes")}
            </button>
          }
        >
          <p>{t("reset_q")}</p>
        </Popup>
      )}
    </main>
  );
}
