import { CheckCircle2, ChartNoAxesColumnIncreasing } from "lucide-react";
import { useEffect, useState } from "react";
import { supabase } from "@plexia/shared";
import { AVATARS } from "./StudentFeatures";

type SharedOption = { label: string; count: number };
type SharedRow = { id: string; title: string; responseCount: number; options: SharedOption[] };
type RankingRow = { nickname: string; avatar: string | null; count: number; points: number; streak: number };

function safeCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100000, Math.trunc(value)));
}

function parseRows(value: unknown): SharedRow[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 40).flatMap((entry, index) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const options = Array.isArray(row.options) ? row.options.slice(0, 30).flatMap((option) => {
      if (!option || typeof option !== "object") return [];
      const item = option as Record<string, unknown>;
      if (typeof item.label !== "string") return [];
      return [{ label: item.label.slice(0, 160), count: safeCount(item.count) }];
    }) : [];
    return [{
      id: typeof row.slideId === "string" ? row.slideId.slice(0, 80) : `shared-${index}`,
      title: typeof row.title === "string" && row.title.trim() ? row.title.slice(0, 160) : `Folie ${index + 1}`,
      responseCount: safeCount(row.responseCount),
      options,
    }];
  });
}

export default function SharedResultsView({ value, sessionId, enabled, showAvatars }: { value: unknown; sessionId: string; enabled: boolean; showAvatars: boolean }) {
  const rows = parseRows(value);
  return (
    <>
    <section className="shared-results" aria-live="polite" aria-label="Freigegebene Klassenergebnisse">
      <header className="shared-results-heading">
        <span className="shared-results-icon"><ChartNoAxesColumnIncreasing size={19} aria-hidden="true" /></span>
        <div><strong>Gemeinsame Ergebnisse</strong><p>Von deiner Lehrkraft freigegebene Klassenübersicht.</p></div>
      </header>
      {rows.length === 0 ? (
        <div className="shared-results-empty"><CheckCircle2 size={19} aria-hidden="true" /><span>Die Lehrkraft hat noch keine Ergebnisse geteilt.</span></div>
      ) : (
        <div className="shared-results-list">
          {rows.map((row) => (
            <article className="shared-result-card" key={row.id}>
              <div className="shared-result-title"><strong>{row.title}</strong><span>{row.responseCount} {row.responseCount === 1 ? "Antwort" : "Antworten"}</span></div>
              {row.options.length > 0 ? (
                <div className="shared-result-options">
                  {row.options.map((option, index) => {
                    const percent = row.responseCount ? Math.min(100, Math.round(option.count / row.responseCount * 100)) : 0;
                    return (
                      <div className="shared-result-option" key={`${index}-${option.label}`}>
                        <div className="shared-result-label"><span>{option.label}</span><strong>{option.count}</strong></div>
                        <div className="shared-result-track" aria-label={`${option.label}: ${option.count} Antworten`}><span style={{ width: `${percent}%` }} /></div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="shared-result-summary">Die Klasse hat Beiträge zu diesem Thema eingereicht.</p>
              )}
            </article>
          ))}
        </div>
      )}
      <p className="shared-results-privacy">In dieser Übersicht stehen zusammengefasste Zahlen, keine individuellen Antworten.</p>
    </section>
    <SessionRanking sessionId={sessionId} enabled={enabled} showAvatars={showAvatars} />
    </>
  );
}

function SessionRanking({ sessionId, enabled, showAvatars }: { sessionId: string; enabled: boolean; showAvatars: boolean }) {
  const [rows, setRows] = useState<RankingRow[]>([]);
  const [state, setState] = useState<"loading" | "ready" | "error">("loading");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!enabled || !supabase) return;
    const client = supabase;
    let active = true;
    let inFlight = false;
    const load = async () => {
      if (inFlight || !navigator.onLine) return;
      inFlight = true;
      try {
        const { data, error } = await client.rpc("get_session_ranking", { p_session_id: sessionId });
        if (error) throw error;
        if (!Array.isArray(data)) throw new Error("Rangliste nicht verfügbar");
        const parsed = data.flatMap((entry): RankingRow[] => {
          if (!entry || typeof entry !== "object" || typeof entry.nickname !== "string") return [];
          const count = typeof entry.correct_count === "number" ? entry.correct_count : Number(entry.correct_count);
          return [{ nickname: entry.nickname.slice(0, 24), avatar: typeof entry.avatar === "string" ? entry.avatar.slice(0, 16) : null, count: safeCount(count), points: Number(entry.points) || 0, streak: Number(entry.streak) || 0 }];
        }).sort((a, b) => b.points - a.points);
        if (active) { setRows(parsed); setState("ready"); }
      } catch {
        if (active) setState("error");
      } finally { inFlight = false; }
    };
    setState("loading");
    void load();
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void load(); }, 6000);
    window.addEventListener("online", load);
    window.addEventListener("focus", load);
    return () => { active = false; window.clearInterval(timer); window.removeEventListener("online", load); window.removeEventListener("focus", load); };
  }, [sessionId, enabled, retry]);
  if (!enabled) return null;
  return (
    <section className="shared-results session-ranking" aria-labelledby="ranking-heading">
      <header className="shared-results-heading"><span className="shared-results-icon"><ChartNoAxesColumnIncreasing size={19} aria-hidden="true" /></span><div><strong id="ranking-heading">Rangliste</strong><p>Richtig beantwortete Quizfragen in dieser Stunde.</p></div></header>
      {state === "loading" && <p className="field-help" role="status">Rangliste wird geladen …</p>}
      {state === "error" && <div role="status"><p>Die Rangliste ist gerade nicht verfügbar.</p><button type="button" className="button button-secondary" onClick={() => setRetry((value) => value + 1)}>Erneut laden</button></div>}
      {state === "ready" && (rows.length === 0 ? <p className="field-help">Noch keine Ergebnisse vorhanden.</p> : <ol className="session-ranking-list">{rows.map((row, index) => {
        const rank = rows.findIndex((other) => other.points === row.points) + 1;
        const avatar = AVATARS.find((item) => item.value === row.avatar);
        return <li className={`session-ranking-row${rank <= 3 ? ` podium-${rank}` : ""}`} key={`${index}-${row.nickname}`}><span>Platz {rank}: </span>{showAvatars && avatar && <span role="img" aria-label={avatar.label}>{avatar.emoji} </span>}<strong>{row.nickname}</strong><span> – {row.points.toLocaleString("de-DE")} Punkte{row.streak > 1 ? ` 🔥${row.streak}` : ""} · {row.count} {row.count === 1 ? "richtige Antwort" : "richtige Antworten"}</span></li>;
      })}</ol>)}
      <p className="shared-results-privacy">Hier sind Nicknames und Punktzahlen für die Klasse sichtbar.</p>
    </section>
  );
}
