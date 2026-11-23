import { useEffect, useState } from "react";
import { createSignedPresentationUrl, type PlexiaSlide, type Presentation } from "@plexia/shared";

// Only these opaque identifiers are accepted by this UI; the glyph is display-only.
export const AVATARS = [
  { value: "fox", emoji: "🦊", label: "Fuchs" }, { value: "panda", emoji: "🐼", label: "Panda" },
  { value: "frog", emoji: "🐸", label: "Frosch" }, { value: "koala", emoji: "🐨", label: "Koala" },
  { value: "octopus", emoji: "🐙", label: "Oktopus" }, { value: "lion", emoji: "🦁", label: "Löwe" },
  { value: "penguin", emoji: "🐧", label: "Pinguin" }, { value: "bee", emoji: "🐝", label: "Biene" },
] as const;

const adjectives = ["Flotter", "Mutiger", "Neugieriger", "Flinker", "Fröhlicher", "Kluger", "Wacher", "Tapferer"];
const nouns = ["Fuchs", "Panda", "Igel", "Dachs", "Falke", "Otter", "Pinguin", "Tiger"];
export function generateNickname(): string {
  const base = `${adjectives[Math.floor(Math.random() * adjectives.length)]} ${nouns[Math.floor(Math.random() * nouns.length)]}`;
  // A random number, never derived from birth dates, identities or other personal data.
  const suffix = String(Math.floor(Math.random() * 100_000)).padStart(5, "0");
  return `${base.slice(0, 19).trimEnd()}${suffix}`;
}

type WordFilter = { mode: "off" | "blacklist" | "whitelist"; match: "exact" | "contains"; terms: string[] };

export function wordAllowed(word: string, slide: PlexiaSlide, presentation: Presentation): boolean {
  if (slide.type !== "wordcloud") return true;
  const extended = presentation as Presentation & { wordFilter?: unknown; settings?: { wordFilter?: unknown } };
  const source = slide.content.wordFilter ?? extended.wordFilter ?? extended.settings?.wordFilter;
  if (!source || typeof source !== "object") return true;
  const filter = source as Partial<WordFilter>;
  if (filter.mode !== "blacklist" && filter.mode !== "whitelist") return true;
  // A candidate is one complete submitted idea, including spaces and punctuation.
  const normalize = (value: string) => value.normalize("NFKC").toLocaleLowerCase("de-DE").trim().replace(/\s+/gu, " ");
  const candidate = normalize(word);
  const terms = Array.isArray(filter.terms) ? filter.terms.filter((term): term is string => typeof term === "string").map(normalize).filter(Boolean) : [];
  const matched = terms.some((term) => filter.match === "contains" ? candidate.includes(term) : candidate === term);
  return filter.mode === "blacklist" ? !matched : matched;
}

/** A global background is a private Storage path, never a persisted signed URL. */
export function SlideBackground({ path }: { path: unknown }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    let timer: number | undefined;
    setUrl(null);
    if (typeof path !== "string" || !path.trim() || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path.trim())) return () => { active = false; };
    const refresh = async () => {
      try {
        const signed = await createSignedPresentationUrl(path.trim());
        if (active) { setUrl(signed); timer = window.setTimeout(refresh, 50 * 60 * 1000); }
      } catch {
        if (active) { setUrl(null); timer = window.setTimeout(refresh, 60 * 1000); }
      }
    };
    void refresh();
    return () => { active = false; if (timer !== undefined) window.clearTimeout(timer); };
  }, [path]);
  if (!url) return null;
  return <img className="slide-background-image" src={url} alt="" aria-hidden="true" onError={() => setUrl(null)} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "cover", borderRadius: "inherit", opacity: 0.16, pointerEvents: "none", zIndex: -1 }} />;
}
