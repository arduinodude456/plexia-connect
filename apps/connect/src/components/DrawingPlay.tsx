import { useEffect, useRef, useState, type FormEvent, type PointerEvent } from "react";
import { getDrawingState, guessDrawing, paintStrokes, saveStrokes, type DrawingState, type Stroke } from "@plexia/shared";
import "./DrawingPlay.css";

const COLORS = ["#352376", "#5638bd", "#ffc952", "#e0435c", "#2f9e6b", "#000000"];

export function DrawingPlay({ sessionId, slideId }: { sessionId: string; slideId: string }) {
  const [state, setState] = useState<DrawingState | null>(null);
  const [guess, setGuess] = useState("");
  const [note, setNote] = useState("");
  const [color, setColor] = useState(COLORS[0]);
  const [width, setWidth] = useState(8);
  const canvas = useRef<HTMLCanvasElement>(null);
  const strokes = useRef<Stroke[]>([]);
  const active = useRef(false);
  const dirty = useRef(false);
  const loaded = useRef("");

  useEffect(() => {
    let live = true, timer = 0, saving = false;
    const poll = async () => {
      try {
        const next = await getDrawingState(sessionId, slideId);
        if (live) setState(next);
      } catch { /* nächster Versuch folgt */ }
      if (live) timer = window.setTimeout(poll, 1000);
    };
    void poll();
    const sender = window.setInterval(() => {
      if (!dirty.current || saving) return;
      dirty.current = false; saving = true;
      void saveStrokes(sessionId, slideId, strokes.current)
        .catch((e: Error) => { dirty.current = true; setNote(e.message); })
        .finally(() => { saving = false; });
    }, 400);
    return () => { live = false; window.clearTimeout(timer); window.clearInterval(sender); };
  }, [sessionId, slideId]);

  const drawing = Boolean(state?.isDrawer && !state.done);

  // Neue Runde oder Neuladen: Stand vom Server übernehmen.
  useEffect(() => {
    if (!state || !canvas.current) return;
    const round = `${state.drawerName}|${state.isDrawer}`;
    if (loaded.current === round && state.remainingMs < 58_000) return;
    if (loaded.current !== round) { strokes.current = state.strokes; loaded.current = round; dirty.current = false; setGuess(""); setNote(""); }
    paintStrokes(canvas.current, strokes.current);
  }, [state]);

  const point = (e: PointerEvent<HTMLCanvasElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return [Math.round((e.clientX - r.left) / r.width * 1000), Math.round((e.clientY - r.top) / r.height * 750)];
  };
  const down = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!drawing || !e.isPrimary) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = point(e);
    strokes.current.push({ c: color, w: width, p: [...p, ...p] });
    active.current = true; dirty.current = true;
    paintStrokes(e.currentTarget, strokes.current);
  };
  const move = (e: PointerEvent<HTMLCanvasElement>) => {
    if (!active.current || !drawing || !e.isPrimary) return;
    const stroke = strokes.current[strokes.current.length - 1];
    const [x, y] = point(e);
    if (!stroke || Math.hypot(x - stroke.p[stroke.p.length - 2], y - stroke.p[stroke.p.length - 1]) < 5) return;
    stroke.p.push(x, y); dirty.current = true;
    paintStrokes(e.currentTarget, strokes.current);
  };
  const edit = (next: Stroke[]) => { strokes.current = next; dirty.current = true; if (canvas.current) paintStrokes(canvas.current, next); };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const value = guess.trim();
    if (!value) return;
    try {
      const correct = await guessDrawing(sessionId, slideId, value);
      setNote(correct ? "Richtig! 🎉" : `„${value}“ ist es nicht.`);
      setGuess("");
      if (correct) setState((s) => s && { ...s, solved: true });
    } catch (e) { setNote((e as Error).message); }
  };

  if (!state) return <div className="dp"><h1>Gleich wird ausgelost …</h1></div>;
  const seconds = Math.ceil(state.remainingMs / 1000);
  if (state.done) return <div className="dp"><p>Gesucht war</p><h1 className="dp-term">{state.term?.split(",")[0]}</h1><p>{state.solved ? "Du hast es erraten! 🎉" : "Schau nach vorn."}</p></div>;
  return <div className="dp">
    <div className="dp-clock" role="timer">{seconds}</div>
    {state.isDrawer ? <>
      <p>Zeichne:</p><h1 className="dp-term">{state.term?.split(",")[0]}</h1>
      <canvas ref={canvas} width={1000} height={750} className="dp-canvas" onPointerDown={down} onPointerMove={move} onPointerUp={() => { active.current = false; }} onPointerCancel={() => { active.current = false; }} />
      <div className="dp-tools">
        {COLORS.map((c) => <button type="button" key={c} aria-label={`Farbe ${c}`} aria-pressed={color === c} className="dp-color" style={{ background: c }} onClick={() => setColor(c)} />)}
        <button type="button" aria-pressed={width === 8} onClick={() => setWidth(8)}>Dünn</button>
        <button type="button" aria-pressed={width === 24} onClick={() => setWidth(24)}>Dick</button>
        <button type="button" onClick={() => edit(strokes.current.slice(0, -1))}>↶ Zurück</button>
        <button type="button" onClick={() => edit([])}>Alles löschen</button>
      </div>
    </> : state.solved ? <h1>Richtig erraten! 🎉</h1> : <>
      <h1>{state.drawerName} zeichnet</h1><p>Schau nach vorn und rate.</p>
      <form onSubmit={submit}>
        <input value={guess} maxLength={40} autoComplete="off" placeholder="Was ist das?" aria-label="Dein Tipp" onChange={(e) => setGuess(e.target.value)} />
        <button type="submit" disabled={!guess.trim()}>Raten</button>
      </form>
    </>}
    <p role="status">{note}</p>
  </div>;
}
