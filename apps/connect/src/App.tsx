import { FullscreenButton, requestPhoneFullscreen } from "./components/Stage";
import { DrawingPlay } from "./components/DrawingPlay";
import { QuizKindInput, type KindValue } from "./components/QuizKindInput";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  ArrowRight,
  Cloud,
  LoaderCircle,
  LockKeyhole,
  Radio,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  hasSupabaseConfig,
  createSnapshotScheduler,
  estimateServerTime,
  resumeStudentSession,
  getServerClock,
  getStudentResponse,
  getSessionSyncSnapshot,
  getMyGroupAssignment,
  getJoinOptions,
  gradeMyQuizResponse,
  joinClassSession,
  setMySessionAvatar,
  subscribeToPresentation,
  subscribeToStudentSession,
  submitResponse,
  supabase,
  uploadStudentPhoto,
  type ClassSession,
  type JoinOptions,
  type PlexiaSlide,
  type Presentation,
  type ServerClockSample,
  type SessionBundle,
} from "@plexia/shared";
import { AVATARS, generateNickname, StageBackground, wordAllowed } from "./components/StudentFeatures";


const RESUME_KEY = "plexia.connect.resume.v1";
interface ResumeEntry { sessionId: string; userId: string; joinCode: string }
interface StudentDraft {
  answer: string; selected: number[]; ideas: string[]; ideaDraft: string;
  photo: File | null; uploadedPhoto: { file: File; path: string } | null; dirty: boolean;
}
function readResumeEntry(): ResumeEntry | null {
  try {
    const entry = JSON.parse(sessionStorage.getItem(RESUME_KEY) || "null") as ResumeEntry | null;
    return entry && typeof entry.sessionId === "string" && typeof entry.userId === "string" && typeof entry.joinCode === "string" ? entry : null;
  } catch { return null; }
}
function storeResumeEntry(entry: ResumeEntry | null) {
  try { if (entry) sessionStorage.setItem(RESUME_KEY, JSON.stringify(entry)); else sessionStorage.removeItem(RESUME_KEY); }
  catch { /* Storage can be disabled; live participation remains available. */ }
}

const MAX_ANSWER_LENGTH = 2000;
const MAX_NICKNAME_LENGTH = 24;

const demoPresentation: Presentation = {
  id: "connect-demo",
  title: "Vom Samenkorn zur Pflanze",
  description: "Eine kleine Beispielaufgabe zum Ausprobieren.",
  theme: "light",
  version: 1,
  updatedAt: "",
  slides: [
    {
      id: "connect-demo-question",
      type: "multiple_choice",
      title: "Was braucht eine Pflanze zum Wachsen?",
      content: {
        question: "Welche Antwort passt am besten?",
        options: ["Licht, Wasser und Luft", "Nur Sand", "Dunkelheit und Salz"],
        allowMultiple: false,
      },
      elements: [],
      background: "#ffffff",
      createdAt: "",
    },
  ],
};

function errorMessage(error: unknown): string {
  const record = error && typeof error === "object" ? error as { message?: unknown; code?: unknown } : null;
  const message = typeof record?.message === "string" ? record.message : "";
  const code = typeof record?.code === "string" ? record.code : "";
  if (/graded quiz response cannot be changed/i.test(message)) return "Diese Quizantwort wurde bereits bewertet und kann nicht mehr geändert werden.";
  if (/reviewed response cannot be changed/i.test(message)) return "Diese Antwort wurde bereits bewertet und kann nicht mehr geändert werden.";
  if (/deadline has passed|response is not editable now/i.test(message)) return "Die Abgabefrist ist abgelaufen oder die Aufgabe ist nicht mehr freigegeben.";
  if (code === "anonymous_provider_disabled" || /anonymous.*(?:disabled|not enabled)|(?:disabled|not enabled).*anonymous/i.test(message)) {
    return "Die anonyme Schüleranmeldung ist noch nicht freigeschaltet. Bitte wende dich an deine Lehrkraft.";
  }
  if (code === "42501" || code === "PGRST301") {
    return "Der Zugriff wurde abgelehnt. Prüfe, ob du noch teilnimmst und die aktuelle Folie freigegeben ist.";
  }
  if (code === "PGRST116" || /not found|nicht gefunden|ended|beendet/i.test(message)) {
    return "Die Stunde oder Teilnahme ist nicht mehr verfügbar. Bitte prüfe den Code bei deiner Lehrkraft.";
  }
  if (/network|fetch|offline|failed to/i.test(message)) {
    return "Die Verbindung hat gerade nicht geklappt. Prüfe dein Internet und versuche es noch einmal.";
  }
  return message || "Das hat gerade nicht geklappt. Bitte versuche es noch einmal.";
}

function contentText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stripStudentPrivateFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripStudentPrivateFields);
  if (!value || typeof value !== "object") return value;
  const privateFields = new Set(["correctIndex", "correct_index", "correctIndices", "correct_indices", "answerKey", "answer_key", "explanation"]);
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !privateFields.has(key))
    .map(([key, child]) => [key, stripStudentPrivateFields(child)]));
}

function sanitizeStudentPresentation(presentation: Presentation): Presentation {
  const clean = stripStudentPrivateFields(presentation) as Record<string, unknown>;
  delete clean.ownerId;
  return clean as unknown as Presentation;
}

function displayStatus(session: ClassSession): { label: string; tone: "live" | "paused" | "ended" } {
  if (session.status === "ended" || session.activityStatus === "ended") return { label: "Stunde beendet", tone: "ended" };
  if (session.status === "paused" || session.activityStatus === "paused") return { label: "Stunde pausiert", tone: "paused" };
  if (session.activityStatus !== "running") return { label: "Warte auf Start", tone: "paused" };
  return { label: "Stunde läuft", tone: "live" };
}

function sessionIsUnavailable(session: ClassSession): boolean {
  return session.status !== "live" || session.activityStatus !== "running";
}

function useServerDeadlineClock(session: ClassSession, deadline: number | null, syncHealthy: boolean) {
  const key = `${session.id}|${session.status}|${session.activityStatus}|${deadline}|${syncHealthy}`;
  const [clock, setClock] = useState<{ key: string; sample: ServerClockSample } | null>(null);
  const [, setTick] = useState(0);

  useEffect(() => {
    setClock(null);
    if (deadline === null || !syncHealthy || session.status !== "live" || session.activityStatus !== "running") return;
    let active = true;
    let revision = 0;
    const refresh = (clear = false) => {
      const requested = ++revision;
      if (clear) setClock(null);
      void getServerClock().then((sample) => {
        if (active && requested === revision) setClock({ key, sample });
      }).catch(() => {
        if (active && requested === revision) setClock(null);
      });
    };
    const resume = () => {
      if (!navigator.onLine || document.visibilityState !== "visible") {
        revision += 1;
        setClock(null);
      } else refresh(true);
    };
    if (navigator.onLine && document.visibilityState === "visible") refresh();
    const tickTimer = window.setInterval(() => setTick((value) => value + 1), 1000);
    const refreshTimer = window.setInterval(() => {
      if (navigator.onLine && document.visibilityState === "visible") refresh();
    }, 15_000);
    window.addEventListener("online", resume);
    window.addEventListener("offline", resume);
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", resume);
    return () => {
      active = false;
      revision += 1;
      window.clearInterval(tickTimer);
      window.clearInterval(refreshTimer);
      window.removeEventListener("online", resume);
      window.removeEventListener("offline", resume);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [key, deadline, syncHealthy, session.status, session.activityStatus]);

  // A sample from a previous slide/deadline/status is never used, even during
  // the render before the effect for the new session state runs.
  const getNow = () => clock?.key === key ? estimateServerTime(clock.sample) : null;
  return { now: getNow(), getNow };
}

function App() {
  const queryCode = useMemo(() => new URLSearchParams(window.location.search).get("code") ?? "", []);
  const [joinCode, setJoinCode] = useState(queryCode.toUpperCase().slice(0, 12));
  const [nickname, setNickname] = useState("");
  const [avatar, setAvatar] = useState("");
  const [joinOptions, setJoinOptions] = useState<{ code: string; options: JoinOptions } | null>(null);
  const optionsRequest = useRef<Promise<void> | null>(null);
  const joiningRef = useRef(false);
  const [bundle, setBundle] = useState<SessionBundle | null>(null);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState("");
  const [sessionError, setSessionError] = useState("");
  const [syncError, setSyncError] = useState("");
  const [syncHealthy, setSyncHealthy] = useState(false);
  const refreshSession = useRef<() => void>(() => {});
  const [resumeEntry, setResumeEntry] = useState<ResumeEntry | null>(() => {
    const entry = readResumeEntry();
    return queryCode && entry && entry.joinCode !== queryCode.trim().toUpperCase() ? null : entry;
  });
  const [resumeAttempt, setResumeAttempt] = useState(0);
  const [resuming, setResuming] = useState(false);
  const [resumeError, setResumeError] = useState("");
  const [demoChoice, setDemoChoice] = useState("");
  const [demoAnswered, setDemoAnswered] = useState(false);

  useEffect(() => {
    const code = joinCode.trim().toUpperCase();
    let active = true;
    setJoinOptions(null);
    setAvatar("");
    // The secured RPC shares a rate limit with joining. Never query partial codes.
    if (!hasSupabaseConfig || !/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{6}$/.test(code) || bundle) return () => { active = false; };
    const timer = window.setTimeout(() => {
      if (joiningRef.current) return;
      const previous = optionsRequest.current;
      const request = (previous ? previous.then(() => getJoinOptions(code)) : getJoinOptions(code)).then((options) => {
        if (active) setJoinOptions({ code, options });
      }).catch(() => {
        // Old servers or a wrong code: ordinary joining remains available.
        if (active) setJoinOptions(null);
      }).finally(() => {
        if (optionsRequest.current === request) optionsRequest.current = null;
      });
      optionsRequest.current = request;
    }, 450);
    return () => { active = false; window.clearTimeout(timer); };
  }, [joinCode, Boolean(bundle)]);

  useEffect(() => {
    if (!resumeEntry || !hasSupabaseConfig) return;
    let active = true;
    setResuming(true);
    setResumeError("");
    void resumeStudentSession(resumeEntry.sessionId, resumeEntry.userId).then((restored) => {
      if (!active) return;
      if (restored.session.status === "ended" || !restored.presentation) {
        setResumeError("Diese Stunde ist beendet. Du kannst zur Startseite zurückkehren.");
        return;
      }
      setNickname(restored.nickname);
      setBundle({ session: restored.session, presentation: sanitizeStudentPresentation(restored.presentation) });
      setResumeEntry(null);
    }).catch((error: unknown) => {
      if (active) setResumeError(errorMessage(error));
    }).finally(() => { if (active) setResuming(false); });
    return () => { active = false; };
  }, [resumeEntry, resumeAttempt]);

  useEffect(() => {
    if (!bundle || !supabase) return;
    let active = true;
    let presentationVersion = "";
    let sessionStatus = "CONNECTING";
    let presentationStatus = "CONNECTING";
    let syncFailure = "";
    const showConnection = () => {
      if (!active) return;
      if (!navigator.onLine) setSyncError("Du bist offline. Deine Eingaben bleiben hier; nach der Wiederverbindung wird die Stunde abgeglichen.");
      else if (syncFailure) setSyncError(syncFailure);
      else if ([sessionStatus, presentationStatus].some((status) => ["CHANNEL_ERROR", "TIMED_OUT", "CLOSED"].includes(status))) {
        setSyncError("Die Live-Verbindung ist unterbrochen. Der regelmäßige Abgleich läuft weiter.");
      } else setSyncError("");
    };
    const scheduler = createSnapshotScheduler(async (isCurrent) => {
      try {
        const snapshot = await getSessionSyncSnapshot(bundle.session.id, bundle.session.presentationId, presentationVersion);
        if (!isCurrent()) return;
        if (snapshot.presentation) presentationVersion = snapshot.presentationVersion;
        setBundle((current) => {
          if (!current || current.session.id !== snapshot.session.id) return current;
          return { ...current, session: snapshot.session, presentation: snapshot.presentation ? sanitizeStudentPresentation(snapshot.presentation) : current.presentation };
        });
        syncFailure = "";
        setSyncHealthy(navigator.onLine);
        showConnection();
      } catch {
        if (!isCurrent()) return;
        syncFailure = "Der aktuelle Stundenstand konnte nicht abgeglichen werden. Bitte prüfe deine Verbindung; Connect versucht es erneut.";
        setSyncHealthy(false);
        showConnection();
      }
    });
    const invalidate = () => { if (active) { setSyncHealthy(false); scheduler.request(); } };
    refreshSession.current = invalidate;
    const statusChanged = (kind: "session" | "presentation", status: string) => {
      if (!active) return;
      if (kind === "session") sessionStatus = status; else presentationStatus = status;
      if (status === "SUBSCRIBED") invalidate();
      showConnection();
    };
    let channel: ReturnType<typeof subscribeToStudentSession> | null = null;
    let presentationChannel: ReturnType<typeof subscribeToPresentation> | null = null;
    try {
      channel = subscribeToStudentSession(bundle.session.id, invalidate, (status) => statusChanged("session", status));
      presentationChannel = subscribeToPresentation(bundle.session.presentationId, invalidate, (status) => statusChanged("presentation", status));
    } catch {
      sessionStatus = "CHANNEL_ERROR";
      showConnection();
    }
    const timer = window.setInterval(() => scheduler.request(false), 6000);
    const onResume = () => {
      if (!navigator.onLine) setSyncHealthy(false);
      else if (document.visibilityState === "visible") invalidate();
      showConnection();
    };
    window.addEventListener("online", onResume);
    window.addEventListener("offline", onResume);
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);
    invalidate();
    return () => {
      active = false;
      scheduler.close();
      refreshSession.current = () => {};
      window.clearInterval(timer);
      window.removeEventListener("online", onResume);
      window.removeEventListener("offline", onResume);
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
      if (channel && supabase) void supabase.removeChannel(channel);
      if (presentationChannel && supabase) void supabase.removeChannel(presentationChannel);
    };
  }, [bundle?.session.id, bundle?.session.presentationId]);

  const handleJoin = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setJoinError("");
    setSessionError("");
    if (!hasSupabaseConfig) return;
    const cleanCode = joinCode.trim().toUpperCase();
    const cleanNickname = nickname.trim();
    if (!cleanCode) {
      setJoinError("Gib zuerst den Zugangscode deiner Lehrkraft ein.");
      return;
    }
    if (!cleanNickname) {
      setJoinError("Wähle einen Nickname, damit deine Lehrkraft deine Antwort zuordnen kann.");
      return;
    }
    requestPhoneFullscreen();
    joiningRef.current = true;
    setJoining(true);
    try {
      if (optionsRequest.current) await optionsRequest.current;
      const joined = await joinClassSession(cleanCode, cleanNickname.slice(0, MAX_NICKNAME_LENGTH));
      const auth = await supabase?.auth.getSession();
      if (auth?.data.session?.user.is_anonymous) storeResumeEntry({ sessionId: joined.session.id, userId: auth.data.session.user.id, joinCode: cleanCode });
      setNickname(cleanNickname.slice(0, MAX_NICKNAME_LENGTH));
      setBundle({ ...joined, presentation: sanitizeStudentPresentation(joined.presentation) });
      const participation = (joined.presentation as Presentation & { participation?: { avatarsEnabled?: boolean } }).participation;
      if (avatar && joinOptions?.code === cleanCode && joinOptions.options.avatarsEnabled && participation?.avatarsEnabled === true) {
        try { await setMySessionAvatar(joined.session.id, avatar); }
        catch { setSessionError("Du bist beigetreten, aber dein Avatar konnte nicht gespeichert werden. Du kannst trotzdem mitmachen."); }
      }
    } catch (error) {
      setJoinError(errorMessage(error));
    } finally {
      joiningRef.current = false;
      setJoining(false);
    }
  };

  const leaveSession = () => {
    storeResumeEntry(null);
    setResumeEntry(null);
    setSyncHealthy(false);
    setSyncError("");
    setBundle(null);
    setSessionError("");
  };


  if (resumeEntry) {
    return <main className="app-shell landing-shell"><section className="join-card" aria-live="polite">
      <h1>Teilnahme wiederherstellen</h1>
      <p>{resuming ? "Deine Stunde wird sicher wieder geladen …" : resumeError || "Die gespeicherte Teilnahme wird geprüft."}</p>
      {!resuming && <button className="button button-primary" type="button" onClick={() => setResumeAttempt((value) => value + 1)}>Erneut versuchen</button>}
      <button className="button button-secondary" type="button" onClick={leaveSession}>Zur Startseite</button>
    </section></main>;
  }

  if (bundle) {
    return (
      <SessionView
        bundle={bundle}
        nickname={nickname.trim().slice(0, MAX_NICKNAME_LENGTH)}
        sessionError={[syncError, sessionError].filter(Boolean).join(" ")}
        syncHealthy={syncHealthy}
        onRefresh={() => refreshSession.current()}
        onError={setSessionError}
        onLeave={leaveSession}
      />
    );
  }

  return (
    <main className="app-shell landing-shell">
      <header className="topbar">
        <a className="brand" href={import.meta.env.BASE_URL} aria-label="PLEXIA Connect Startseite">
          <span className="brand-mark" aria-hidden="true"><span /><span /><span /></span>
          <span>PLEXIA <b>Connect</b></span>
        </a>
        <div className="private-pill"><LockKeyhole size={15} aria-hidden="true" /> Ohne Konto</div>
      </header>

      <section className="welcome-grid">
        <div className="welcome-copy">
          <span className="eyebrow"><Sparkles size={15} aria-hidden="true" /> MITMACHEN LEICHT GEMACHT</span>
          <h1>Deine Stunde.<br /><span>Deine Ideen.</span></h1>
          <p className="intro-copy">Mit dem Code deiner Lehrkraft bist du direkt dabei. Kein Konto, kein Passwort – nur du und deine Klasse.</p>
          <div className="privacy-note"><ShieldCheck size={19} aria-hidden="true" /><span><strong>Privat in dieser Sitzung.</strong> Wir fragen nur nach einem Nickname, damit deine Beiträge zugeordnet werden können.</span></div>
        </div>

        <section className="join-card" aria-labelledby="join-heading">
          {!hasSupabaseConfig && <DemoModeBanner />}
          <div className="card-icon"><Radio size={22} aria-hidden="true" /></div>
          <h2 id="join-heading">Bei einer Stunde mitmachen</h2>
          <p className="card-intro">Den Zugangscode findest du bei deiner Lehrkraft.</p>
          <form onSubmit={handleJoin} noValidate>
            <label className="field-label" htmlFor="join-code">Zugangscode</label>
            <input
              className="text-input code-input"
              id="join-code"
              name="join-code"
              autoComplete="off"
              autoCapitalize="characters"
              maxLength={12}
              placeholder="z. B. PFLANZE"
              value={joinCode}
              onChange={(event) => setJoinCode(event.target.value.toUpperCase().replace(/\s/g, ""))}
              aria-describedby="code-help"
              disabled={!hasSupabaseConfig || joining}
            />
            <span className="field-help" id="code-help">Buchstaben und Zahlen – Groß-/Kleinschreibung ist egal.</span>
            <label className="field-label nickname-label" htmlFor="nickname">Dein Nickname</label>
            <input
              className="text-input"
              id="nickname"
              name="nickname"
              autoComplete="nickname"
              maxLength={MAX_NICKNAME_LENGTH}
              placeholder="Wie soll die Klasse dich nennen?"
              value={nickname}
              onChange={(event) => setNickname(event.target.value)}
              aria-describedby="nickname-help"
              disabled={!hasSupabaseConfig || joining}
            />
            <span className="field-help" id="nickname-help">Bitte keine persönlichen Daten eingeben.</span>
            {joinOptions?.code === joinCode.trim().toUpperCase() && joinOptions.options.nicknameGeneratorEnabled && <button className="button button-secondary nickname-generator" type="button" disabled={joining} onClick={() => setNickname(generateNickname())}>Nickname vorschlagen</button>}
            {joinOptions?.code === joinCode.trim().toUpperCase() && joinOptions.options.avatarsEnabled && <fieldset className="avatar-picker" disabled={joining}>
              <legend className="field-label">Dein Avatar <span className="optional-label">optional</span></legend>
              <div className="avatar-options">{AVATARS.map((item) => <label className={`avatar-option${avatar === item.value ? " selected" : ""}`} key={item.value}><input type="radio" name="avatar" value={item.value} checked={avatar === item.value} onChange={() => setAvatar(item.value)} /><span aria-hidden="true">{item.emoji}</span><span className="avatar-label">{item.label}</span></label>)}</div>
              {avatar && <button className="button button-secondary" type="button" onClick={() => setAvatar("")}>Ohne Avatar teilnehmen</button>}
            </fieldset>}
            {joinError && <p className="form-error" role="alert">{joinError}</p>}
            {hasSupabaseConfig && (
              <button className="button button-primary join-button" type="submit" disabled={joining}>
                {joining ? <><LoaderCircle size={18} className="spin" aria-hidden="true" /> Verbindung wird hergestellt …</> : <>Zur Stunde <ArrowRight size={18} aria-hidden="true" /></>}
              </button>
            )}
          </form>
          {!hasSupabaseConfig && <DemoActivity choice={demoChoice} answered={demoAnswered} onChoice={setDemoChoice} onAnswer={() => setDemoAnswered(true)} />}
        </section>
      </section>

      <section className="how-it-works" aria-label="So funktioniert Connect">
        <div><span className="step-number">01</span><div><strong>Code eingeben</strong><p>Du bekommst ihn in deiner Stunde.</p></div></div>
        <div><span className="step-number">02</span><div><strong>Nickname wählen</strong><p>Ein Name reicht völlig aus.</p></div></div>
        <div><span className="step-number">03</span><div><strong>Mitmachen</strong><p>Fragen beantworten und Ideen teilen.</p></div></div>
      </section>
      <footer className="site-footer">PLEXIA Connect · Gemeinsam lernen, ohne Anmeldung.</footer>
    </main>
  );
}

function DemoModeBanner() {
  return (
    <div className="demo-banner" role="status">
      <div className="demo-banner-icon"><Cloud size={17} aria-hidden="true" /></div>
      <div><strong>Demomodus – keine echte Teilnahme</strong><span>Die Verbindung zum Klassenraum ist noch nicht eingerichtet. Probiere unten eine Beispielaufgabe aus.</span></div>
    </div>
  );
}

function DemoActivity({ choice, answered, onChoice, onAnswer }: { choice: string; answered: boolean; onChoice: (value: string) => void; onAnswer: () => void }) {
  const demoSlide = demoPresentation.slides[0];
  const options = demoSlide.content.options ?? [];
  return (
    <section className="demo-activity" aria-labelledby="demo-title">
      <div className="demo-activity-heading"><span className="demo-tag">BEISPIELAUFGABE</span><span className="demo-local"><LockKeyhole size={13} aria-hidden="true" /> nur lokal</span></div>
      <h3 id="demo-title">{demoSlide.title}</h3>
      <p>{contentText(demoSlide.content.question)}</p>
      <div className="demo-options">
        {options.map((option) => (
          <label className={`demo-option${choice === option ? " selected" : ""}`} key={option}>
            <input type="radio" name="demo-answer" value={option} checked={choice === option} disabled={answered} onChange={() => onChoice(option)} />
            <span className="custom-radio" aria-hidden="true" />{option}
          </label>
        ))}
      </div>
      {answered ? (
        <p className={`demo-feedback ${choice === options[0] ? "correct" : "try-again"}`} role="status">
          {choice === options[0] ? "Genau! Pflanzen brauchen Licht, Wasser und Luft." : "Danke fürs Ausprobieren. Pflanzen brauchen Licht, Wasser und Luft."}
          <span>Diese Antwort wurde nicht an eine Lehrkraft gesendet.</span>
        </p>
      ) : (
        <button className="button button-secondary demo-submit" type="button" disabled={!choice} onClick={onAnswer}>Antwort ausprobieren <ArrowRight size={16} aria-hidden="true" /></button>
      )}
    </section>
  );
}

function SessionView({
  bundle,
  nickname,
  sessionError,
  syncHealthy,
  onRefresh,
  onError,
  onLeave,
}: {
  bundle: SessionBundle;
  nickname: string;
  sessionError: string;
  syncHealthy: boolean;
  onRefresh: () => void;
  onError: (message: string) => void;
  onLeave: () => void;
}) {
  const { session, presentation } = bundle;
  const drafts = useRef<Record<string, StudentDraft>>({});
  const writing = useRef(new Set<string>());
  const [writingSlides, setWritingSlides] = useState<string[]>([]);
  const [completedWrites, setCompletedWrites] = useState<Record<string, number>>({});
  const hasDraft = () => Object.values(drafts.current).some((draft) => draft.dirty);
  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (Object.values(drafts.current).some((draft) => draft.dirty)) {
        event.preventDefault(); event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  const leaveWithWarning = () => {
    if (hasDraft() && !window.confirm("Du hast noch nicht gesendete Eingaben. Beim Verlassen gehen diese Entwürfe verloren. Wirklich verlassen?")) return;
    onLeave();
  };
  const beginSubmit = (id: string) => {
    if (writing.current.has(id)) return false;
    writing.current.add(id); setWritingSlides([...writing.current]); return true;
  };
  const endSubmit = (id: string, success: boolean) => {
    writing.current.delete(id); setWritingSlides([...writing.current]);
    if (success) setCompletedWrites((current) => ({ ...current, [id]: (current[id] ?? 0) + 1 }));
  };
  // Do not substitute the last slide for an out-of-date/invalid server index.
  const slide = presentation.slides[session.currentSlideIndex];
  const status = displayStatus(session);
  const unavailable = sessionIsUnavailable(session);
  const interactive = Boolean(slide) && isInteractive(slide.type);
  const idleText = status.tone === "ended" ? "Stunde beendet" : session.activityStatus === "paused" || session.status === "paused" ? "Pause" : "Noch keine Aufgabe";
  return (
    <main className="stage">
      <StageBackground path={(presentation as Presentation & { backgroundImage?: unknown }).backgroundImage} color={slide?.background} />
      {sessionError && <p className="st-alert" role="alert">{sessionError}</p>}
      {(unavailable || !interactive) && <section className="st-idle">
        <h1 role="status">{idleText}</h1>
        <div className="st-idle-actions">
          <FullscreenButton />
          <button type="button" className="st-link" onClick={leaveWithWarning}>Verlassen</button>
        </div>
      </section>}
      {slide && interactive && (
        <div hidden={unavailable} className="st-slide">{slide.type === "drawing" ? (!unavailable && <DrawingPlay key={`${session.id}-${slide.id}`} sessionId={session.id} slideId={slide.id} />) : <SlideView
          key={`${session.id}-${slide.id}`}
          slide={slide}
          session={session}
          presentation={presentation}
          nickname={nickname}
          onError={onError}
          syncHealthy={syncHealthy}
          onRefresh={onRefresh}
          drafts={drafts}
          submitting={writingSlides.includes(slide.id)}
          beginSubmit={beginSubmit}
          endSubmit={endSubmit}
          completedWrites={completedWrites[slide.id] ?? 0}
        />}</div>
      )}
    </main>
  );
}

function isInteractive(type: PlexiaSlide["type"]): boolean {
  return !["standard", "video", "results"].includes(type);
}

function SlideView({
  slide,
  session,
  presentation,
  nickname,
  onError,
  syncHealthy,
  onRefresh,
  drafts,
  submitting,
  beginSubmit,
  endSubmit,
  completedWrites,
}: {
  slide: PlexiaSlide;
  session: ClassSession;
  presentation: Presentation;
  nickname: string;
  onError: (message: string) => void;
  syncHealthy: boolean;
  onRefresh: () => void;
  drafts: React.RefObject<Record<string, StudentDraft>>;
  submitting: boolean;
  beginSubmit: (id: string) => boolean;
  endSubmit: (id: string, success: boolean) => void;
  completedWrites: number;
}) {
  const savedDraft = drafts.current[slide.id];
  const [answer, setAnswer] = useState(savedDraft?.answer ?? "");
  const [selected, setSelected] = useState<number[]>(savedDraft?.selected ?? []);
  const [ideas, setIdeas] = useState<string[]>(savedDraft?.ideas ?? []);
  const [ideaDraft, setIdeaDraft] = useState(savedDraft?.ideaDraft ?? "");
  const [photo, setPhoto] = useState<File | null>(savedDraft?.photo ?? null);
  const [uploadedPhoto, setUploadedPhoto] = useState<StudentDraft["uploadedPhoto"]>(savedDraft?.uploadedPhoto ?? null);
  const dirty = useRef(savedDraft?.dirty ?? false);
  const mounted = useRef(true);
  const previousCompletedWrites = useRef(completedWrites);
  const [responseLoading, setResponseLoading] = useState(true);
  const [hasExistingResponse, setHasExistingResponse] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  const [groupNumber, setGroupNumber] = useState<number | null>(null);
  const [groupError, setGroupError] = useState("");
  const [photoError, setPhotoError] = useState("");
  const [justSent, setJustSent] = useState(false);
  const [ideaError, setIdeaError] = useState("");
  const [quizFeedback, setQuizFeedback] = useState<"idle" | "loading" | "correct" | "incorrect" | "error">("idle");
  const gradeRevision = useRef(0);
  // Kurzes haptisches Feedback auf Handys (wird von Browsern ohne Vibration ignoriert).
  useEffect(() => {
    if (typeof navigator === "undefined" || typeof navigator.vibrate !== "function") return;
    if (quizFeedback === "correct") navigator.vibrate([30, 50, 30]);
    else if (quizFeedback === "incorrect") navigator.vibrate(90);
  }, [quizFeedback]);
  const supportsIdeas = slide.type === "mindmap" || slide.type === "brainstorm" || slide.type === "wordcloud";
  const isChoice = slide.type === "multiple_choice" || slide.type === "poll";
  const kind = slide.type === "multiple_choice" && ["type", "slider", "puzzle", "pin"].includes(String(slide.content.quizKind));
  const [kindState, setKindState] = useState<{ id: string; v: KindValue }>({ id: "", v: null });
  const kindValue = kindState.id === slide.id ? kindState.v : null;
  const options = Array.isArray(slide.content.options) ? slide.content.options.filter((item): item is string => typeof item === "string") : [];
  const isOpenResponse = slide.type === "free_text" || slide.type === "worksheet" || slide.type === "photo_task" || slide.type === "group_work";
  const canRespond = isChoice || isOpenResponse || supportsIdeas;
  const deadlineValue = (session as ClassSession & { activityDeadline?: string | null }).activityDeadline;
  const parsedDeadline = slide.type === "multiple_choice" && typeof deadlineValue === "string" ? Date.parse(deadlineValue) : NaN;
  const deadline = Number.isFinite(parsedDeadline) ? parsedDeadline : null;
  const serverClock = useServerDeadlineClock(session, deadline, syncHealthy);
  const timeExpired = deadline !== null && serverClock.now !== null && serverClock.now >= deadline;
  const remainingSeconds = deadline === null || serverClock.now === null ? null : Math.ceil(Math.max(0, deadline - serverClock.now) / 1000);
  const quizSubmitted = slide.type === "multiple_choice" && hasExistingResponse;
  const unavailable = sessionIsUnavailable(session) || !syncHealthy || reviewed || timeExpired || quizSubmitted;

  const loadQuizFeedback = () => {
    if (slide.type !== "multiple_choice") return;
    const revision = ++gradeRevision.current;
    setQuizFeedback("loading");
    void gradeMyQuizResponse(session.id, slide.id).then(({ isCorrect }) => {
      if (mounted.current && gradeRevision.current === revision) setQuizFeedback(isCorrect ? "correct" : "incorrect");
    }).catch(() => {
      if (mounted.current && gradeRevision.current === revision) setQuizFeedback("error");
    });
  };

  useEffect(() => {
    drafts.current[slide.id] = { answer, selected, ideas, ideaDraft, photo, uploadedPhoto, dirty: dirty.current };
  }, [drafts, slide.id, answer, selected, ideas, ideaDraft, photo, uploadedPhoto]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; gradeRevision.current += 1; }; }, []);
  useEffect(() => {
    if (completedWrites === previousCompletedWrites.current) return;
    previousCompletedWrites.current = completedWrites;
    dirty.current = false;
    setHasExistingResponse(true);
    setPhoto(null); setUploadedPhoto(null);
    if (supportsIdeas) {
      setIdeas(drafts.current[slide.id]?.ideas ?? []);
      setIdeaDraft(drafts.current[slide.id]?.ideaDraft ?? "");
    }
    setJustSent(true);
  }, [completedWrites]);
  useEffect(() => {
    let active = true;
    let groupTimer: number | undefined;
    if (!canRespond) return () => { active = false; };
    setResponseLoading(true);
    let groupScheduler: ReturnType<typeof createSnapshotScheduler> | undefined;
    const refreshGroup = () => groupScheduler?.request();
    if (slide.type === "group_work") {
      groupScheduler = createSnapshotScheduler(async (isCurrent) => {
        try {
          const assignment = await getMyGroupAssignment(session.id, slide.id);
          if (isCurrent()) { setGroupNumber(assignment?.groupNumber ?? null); setGroupError(""); }
        } catch {
          if (isCurrent()) setGroupError("Die Gruppenzuteilung konnte nicht abgeglichen werden.");
        }
      });
      groupScheduler.request();
      groupTimer = window.setInterval(() => groupScheduler?.request(false), 2500);
      window.addEventListener("online", refreshGroup);
      window.addEventListener("focus", refreshGroup);
    }
    void getStudentResponse(session.id, slide.id).then((response) => {
      if (!active || !response) return;
      setHasExistingResponse(true);
      setReviewed(Boolean(response.reviewed));
      if (dirty.current && slide.type !== "multiple_choice") return;
      if (slide.type === "multiple_choice") dirty.current = false;
      if (supportsIdeas) {
        const savedIdeas = response.answerJson.ideas;
        setIdeas(Array.isArray(savedIdeas) ? savedIdeas.filter((idea): idea is string => typeof idea === "string") : response.answerText.split("\n").filter(Boolean));
      } else if (isChoice) {
        const savedIndices = response.answerJson.choiceIndices;
        const savedChoices = response.answerJson.choices;
        if (Array.isArray(savedIndices)) {
          setSelected(savedIndices.filter((item): item is number => Number.isInteger(item) && item >= 0 && item < options.length));
        } else {
          const choices = Array.isArray(savedChoices) ? savedChoices.filter((choice): choice is string => typeof choice === "string") : response.answerText.split(", ").filter(Boolean);
          setSelected(choices.map((choice) => options.indexOf(choice)).filter((index) => index >= 0));
        }
        if (slide.type === "multiple_choice") loadQuizFeedback();
      } else {
        setAnswer(response.answerText);
      }
    }).catch((error) => {
      if (active) onError(errorMessage(error));
    }).finally(() => {
      if (active) setResponseLoading(false);
    });
    return () => {
      active = false; groupScheduler?.close();
      if (groupTimer !== undefined) window.clearInterval(groupTimer);
      window.removeEventListener("online", refreshGroup);
      window.removeEventListener("focus", refreshGroup);
    };
  }, [session.id, slide.id, canRespond, isChoice, supportsIdeas, onError]);

  const toggleOption = (option: number) => {
    const multiple = slide.content.allowMultiple === true;
    dirty.current = true;
    gradeRevision.current += 1;
    setQuizFeedback("idle");
    setJustSent(false);
    // A single choice is submitted by the tap itself.
    const next = !multiple ? [option] : selected.includes(option) ? selected.filter((item) => item !== option) : [...selected, option];
    setSelected(next);
    if (!multiple) void send({ selected: next });
  };

  const recheckReview = async () => {
    setResponseLoading(true);
    try {
      const response = await getStudentResponse(session.id, slide.id);
      if (!response) throw new Error("Deine Antwort konnte nicht gefunden werden.");
      if (mounted.current) {
        setReviewed(Boolean(response.reviewed));
      }
    } catch (error) {
      if (mounted.current) onError(errorMessage(error));
    } finally {
      if (mounted.current) setResponseLoading(false);
    }
  };

  const send = async (override: { selected?: number[] } = {}) => {
    const chosen = override.selected ?? selected;
    const draftIdea = ideaDraft.trim().slice(0, 180);
    if (!canRespond || sessionIsUnavailable(session) || !syncHealthy || reviewed || quizSubmitted || submitting) return;
    const submitTime = serverClock.getNow();
    if (deadline !== null && submitTime !== null && submitTime >= deadline) {
      onError("Die Zeit für diese Quizfrage ist abgelaufen. Eine Abgabe ist nicht mehr möglich.");
      return;
    }
    let nextIdeas = ideas;
    if (supportsIdeas) {
      if (!draftIdea) return;
      if (ideas.length >= 10) return;
      if (!wordAllowed(draftIdea, slide, presentation)) {
        setIdeaError("Dieser Begriff ist nicht zugelassen.");
        return;
      }
      setIdeaError("");
      nextIdeas = [...ideas, draftIdea];
    }
    const answerText = kind ? (kindValue === null || (Array.isArray(kindValue) && kindValue.length !== options.length) ? "" : typeof kindValue === "object" ? JSON.stringify(kindValue) : String(kindValue)) : supportsIdeas ? nextIdeas.join("\n") : isChoice ? chosen.map((index) => options[index]).filter((option): option is string => typeof option === "string").join(", ") : answer.trim();
    if (!answerText && !photo) {
      onError("Gib zuerst eine Antwort ein oder füge ein Foto hinzu.");
      return;
    }
    if (answerText.length > MAX_ANSWER_LENGTH) {
      onError(`Deine Antwort darf höchstens ${MAX_ANSWER_LENGTH} Zeichen lang sein.`);
      return;
    }
    if (!beginSubmit(slide.id)) return;
    onError("");
    let success = false;
    try {
      let mediaPath: string | undefined;
      if (photo) {
        mediaPath = uploadedPhoto?.file === photo ? uploadedPhoto.path : await uploadStudentPhoto(session.id, photo);
        const uploaded = { file: photo, path: mediaPath };
        if (drafts.current[slide.id]) drafts.current[slide.id].uploadedPhoto = uploaded;
        if (mounted.current) setUploadedPhoto(uploaded);
      }
      await submitResponse({
        sessionId: session.id,
        slideId: slide.id,
        nickname,
        answerText,
        answerJson: kind ? { value: kindValue } : supportsIdeas ? { ideas: nextIdeas } : isChoice ? { choices: chosen.map((index) => options[index]), ...(slide.type === "multiple_choice" ? { choiceIndices: chosen } : {}) } : {},
        ...(mediaPath ? { mediaPath } : {}),
      });
      success = true;
      dirty.current = false;
      const draft = drafts.current[slide.id];
      if (draft) {
        draft.dirty = false; draft.photo = null; draft.uploadedPhoto = null;
        if (supportsIdeas) { draft.ideas = nextIdeas; draft.ideaDraft = ""; }
      }
      if (mounted.current) {
        setHasExistingResponse(true);
        if (supportsIdeas) { setIdeas(nextIdeas); setIdeaDraft(""); }
        setJustSent(true);
        setPhoto(null);
        setUploadedPhoto(null);
        if (slide.type === "multiple_choice") loadQuizFeedback();
      }
      const input = document.getElementById(`photo-${slide.id}`) as HTMLInputElement | null;
      if (input) input.value = "";
    } catch (error) {
      onRefresh();
      // A timeout or race can occur after the server stored and graded an answer.
      // Re-read our own response before offering a retry of an immutable quiz.
      let recovered = false;
      if (slide.type === "multiple_choice") {
        try {
          const response = await getStudentResponse(session.id, slide.id);
          if (response) {
            recovered = true;
            success = true;
            dirty.current = false;
            if (drafts.current[slide.id]) drafts.current[slide.id].dirty = false;
            if (mounted.current) {
              const indices = response.answerJson.choiceIndices;
              const choices = response.answerJson.choices;
              if (Array.isArray(indices)) setSelected(indices.filter((item): item is number => Number.isInteger(item) && item >= 0 && item < options.length));
              else if (Array.isArray(choices)) setSelected(choices.filter((item): item is string => typeof item === "string").map((item) => options.indexOf(item)).filter((index) => index >= 0));
              setHasExistingResponse(true);
              onError("");
              loadQuizFeedback();
            }
          }
        } catch { /* Preserve the original error and the student's draft. */ }
      }
      if (!recovered) onError(`${errorMessage(error)} Deine Eingabe bleibt erhalten.`);
    } finally {
      endSubmit(slide.id, success);
    }
  };

  const prompt = contentText(slide.content.question) || contentText(slide.content.prompt) || contentText(slide.content.instructions) || contentText(slide.content.body) || slide.title;
  // Questions (quiz, poll) show the question; text tasks show nothing but the input.
  const isQuestion = slide.type === "multiple_choice" || slide.type === "poll";
  const multiple = slide.content.allowMultiple === true;
  const isPhotoTask = slide.type === "photo_task";
  const maxIdeas = supportsIdeas && ideas.length >= 10;
  const sent = supportsIdeas ? justSent && !ideaDraft : justSent || (hasExistingResponse && !dirty.current);
  const locked = unavailable || submitting || responseLoading;
  const placeholder = slide.type === "group_work" && groupNumber ? `Gruppe ${groupNumber}: ${prompt}` : prompt;
  const empty = supportsIdeas ? !ideaDraft.trim() || maxIdeas
    : kind ? kindValue === null
    : isChoice ? selected.length === 0
    : !answer.trim() && !photo;
  const usesText = supportsIdeas || isOpenResponse;
  const needsButton = usesText || kind || (isChoice && multiple);
  // Short explanation, only where more than one entry or tap is expected.
  const hint = supportsIdeas
    ? maxIdeas ? "Alle 10 Begriffe sind gesendet."
    : ideas.length ? `${ideas.length} von 10 gesendet. Du kannst noch mehr schicken.`
    : "Ein Begriff pro „Senden“. Du kannst bis zu 10 schicken."
    : kind && slide.content.quizKind === "puzzle" ? "Tippe alle Felder in der richtigen Reihenfolge an, dann „Senden“. Nochmal antippen nimmt ein Feld zurück."
    : isChoice && !kind && multiple ? "Mehrere Antworten möglich: alle passenden antippen, dann „Senden“."
    : "";
  const buttonLabel = submitting ? "Wird gesendet …" : reviewed ? "Bewertet – erneut prüfen" : maxIdeas ? "10 von 10 gesendet ✓" : sent ? "Gesendet ✓" : "Senden";

  return (
    <form className={`st-form${isQuestion ? " question" : " task"}${usesText ? " text" : ""}`} onSubmit={(event) => { event.preventDefault(); void send(); }}>
      {isQuestion && <header className="st-head">
        {deadline !== null && <div className={`st-timer${timeExpired ? " expired" : remainingSeconds !== null && remainingSeconds <= 5 ? " urgent" : ""}`} role="timer" aria-label="Verbleibende Sekunden">
          {remainingSeconds === null ? "…" : remainingSeconds}
        </div>}
        <h1>{prompt}</h1>
      </header>}

      {hint && <p className="st-hint" id={`hint-${slide.id}`}>{hint}</p>}

      {kind && <QuizKindInput content={slide.content} value={kindValue} onChange={(value: KindValue) => { dirty.current = true; setJustSent(false); setKindState({ id: slide.id, v: value }); }} disabled={locked} />}

      {isChoice && !kind && <div className="st-tiles" role="group" aria-label={multiple ? "Wähle eine oder mehrere Antworten" : "Wähle eine Antwort"}>
        {options.map((option, index) => {
          const chosen = selected.includes(index);
          const mark = chosen && quizFeedback === "correct" ? "✓" : chosen && quizFeedback === "incorrect" ? "✗" : chosen && (multiple || hasExistingResponse) ? "●" : "";
          return <button type="button" key={`${option}-${index}`} className={`st-tile c${index % 4}${chosen ? " chosen" : ""}${selected.length ? " has-choice" : ""}`} aria-pressed={chosen} disabled={locked} onClick={() => toggleOption(index)}>
            <span className="st-glyph" aria-hidden="true">{["▲", "◆", "●", "■"][index % 4]}</span>
            <span className="st-label">{option}</span>
            {mark && <span className="st-mark" aria-hidden="true">{mark}</span>}
          </button>;
        })}
      </div>}

      {supportsIdeas && <textarea className="st-field" aria-label={prompt} aria-describedby={`hint-${slide.id}`} placeholder={placeholder} maxLength={180} value={ideaDraft} disabled={locked || maxIdeas}
        onChange={(event) => { dirty.current = true; setJustSent(false); setIdeaError(""); setIdeaDraft(event.target.value); }}
        onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(); } }} />}

      {isOpenResponse && <textarea className="st-field" aria-label={prompt} placeholder={placeholder} maxLength={MAX_ANSWER_LENGTH} value={answer} disabled={locked}
        onChange={(event) => { dirty.current = true; setJustSent(false); setAnswer(event.target.value); }} />}

      {isPhotoTask && <label className="st-photo">
        <input type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" capture="environment" disabled={locked} onChange={(event: ChangeEvent<HTMLInputElement>) => {
          const file = event.target.files?.[0] ?? null;
          setPhotoError("");
          if (file && (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 12 * 1024 * 1024)) {
            setPhoto(null); setPhotoError("Bitte ein PNG-, JPEG- oder WebP-Foto bis 12 MB wählen."); event.target.value = ""; return;
          }
          dirty.current = true; setJustSent(false); setUploadedPhoto(null); setPhoto(file);
        }} />
        <span>{photo ? "Foto ausgewählt ✓" : "📷 Foto"}</span>
      </label>}

      {(ideaError || photoError) && <p className="st-alert inline" role="alert">{ideaError || photoError}</p>}
      {slide.type === "group_work" && groupError && <p className="st-alert inline" role="alert">{groupError}</p>}
      {quizFeedback === "error" && <button type="button" className="st-send" onClick={loadQuizFeedback}>Auswertung erneut laden</button>}

      {needsButton && !(quizSubmitted && !usesText) && <button className="st-send" type={reviewed ? "button" : "submit"} onClick={reviewed ? () => void recheckReview() : undefined}
        disabled={reviewed ? responseLoading || submitting : locked || empty}>{buttonLabel}</button>}

      <span className="visually-hidden" role="status">
        {timeExpired ? "Die Zeit ist abgelaufen." : quizFeedback === "correct" ? "Richtig!" : quizFeedback === "incorrect" ? "Leider nicht richtig." : justSent ? "Deine Antwort ist angekommen." : ""}
      </span>
    </form>
  );
}

export default App;
