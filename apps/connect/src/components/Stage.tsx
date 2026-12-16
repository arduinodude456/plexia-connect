import { useEffect, useState } from "react";

export function FullscreenButton() {
  const [full, setFull] = useState(false);
  useEffect(() => {
    const sync = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  if (!document.fullscreenEnabled) return null;
  return <button type="button" className="fullscreen-button" onClick={() => void (full ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => undefined)}>{full ? "✕ Vollbild beenden" : "⛶ Vollbild"}</button>;
}

/** Kurzer Zwischenbildschirm bei jedem Folienwechsel; blockiert keine Eingaben. */
export function SlideIntro({ number, title, quiz }: { number: number; title: string; quiz: boolean }) {
  return <div className="slide-intro" aria-hidden="true">
    <i>▲</i><i>◆</i><i>●</i><i>■</i>
    <small>{quiz ? "Mach dich bereit!" : `Folie ${number}`}</small>
    <strong>{title}</strong>
  </div>;
}
