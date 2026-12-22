import { useEffect, useState } from "react";

/** Phones only, and only from a tap. iPhone Safari has no page fullscreen and ignores this. */
export function requestPhoneFullscreen() {
  if (!document.fullscreenEnabled || document.fullscreenElement || !window.matchMedia("(pointer: coarse)").matches) return;
  void document.documentElement.requestFullscreen().catch(() => undefined);
}

export function FullscreenButton() {
  const [full, setFull] = useState(Boolean(document.fullscreenElement));
  useEffect(() => {
    const sync = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener("fullscreenchange", sync);
    return () => document.removeEventListener("fullscreenchange", sync);
  }, []);
  if (!document.fullscreenEnabled || full) return null;
  return <button type="button" className="st-link" onClick={() => void document.documentElement.requestFullscreen().catch(() => undefined)}>Vollbild</button>;
}
