// Sharing a link: a popup with Send (the system's share sheet), Copy link and QR code, plus any extra buttons of the caller
// (the event's Instagram Story and LinkedIn). The QR code is a page of its own, to show to the people next to you; it is drawn
// on the spot by uqr, loaded with the first QR code shown.
import { useEffect, useState, type ReactNode } from "react";
import { t } from "../../i18n";
import { Icon } from "../Icon";
import { Popup } from "../Popup/Popup";
import { copy, share } from "../Links/Links";

/** the QR code of url, big, black on white whatever the theme (scanners want it so), with the link below it */
export function QrPopup({
  title,
  url,
  onClose,
  back,
}: {
  title: string;
  url: string;
  onClose: () => void;
  back?: () => void;
}) {
  const [svg, setSvg] = useState("");
  useEffect(() => {
    let live = true;
    void import("uqr").then(({ renderSVG }) => live && setSvg(renderSVG(url, { border: 2 })));
    return () => {
      live = false;
    };
  }, [url]);
  return (
    <Popup title={title} onClose={onClose} back={back}>
      {/* the SVG is uqr's own output for our URL: no outside markup reaches it */}
      <div className="qr" role="img" aria-label={t("qr_code")} dangerouslySetInnerHTML={{ __html: svg }} />
      <p className="qrurl">{url}</p>
    </Popup>
  );
}

/** the share popup; children are extra buttons above Send */
export function SharePopup({
  title,
  text,
  url,
  onClose,
  children,
}: {
  title: string;
  text?: string;
  url: string;
  onClose: () => void;
  children?: ReactNode;
}) {
  const [qr, setQr] = useState(false);
  const then = (go: Promise<unknown>) => {
    void go;
    onClose();
  };
  if (qr) return <QrPopup title={title} url={url} onClose={onClose} back={() => setQr(false)} />;
  return (
    <Popup title={t("share")} onClose={onClose}>
      <div className="choice sharepop">
        {children}
        {"share" in navigator ? (
          <button className="btn big alt" type="button" onClick={() => then(share({ title, text, url }))}>
            <Icon name="share" />
            {t("share_send")}
          </button>
        ) : null}
        <button className="btn big alt" type="button" onClick={() => then(copy(url))}>
          <Icon name="ext" />
          {t("copy_link")}
        </button>
        <button className="btn big alt" type="button" onClick={() => setQr(true)}>
          <Icon name="qr" />
          {t("qr_code")}
        </button>
      </div>
    </Popup>
  );
}
