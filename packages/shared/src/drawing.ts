import { requireSupabase } from "./backend";

/** Koordinaten: 1000 x 750; p = [x0, y0, x1, y1, …]. */
export interface Stroke { c: string; w: number; p: number[] }
export interface DrawingState {
  drawerName: string; isDrawer: boolean; done: boolean; remainingMs: number; term: string | null;
  strokes: Stroke[]; solved: boolean;
  wrong: Array<{ id: number; nickname: string; guess: string }>;
  winners: Array<{ nickname: string; points: number }>;
}

async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await requireSupabase().rpc(name, args);
  if (error) throw new Error(error.message);
  return data as T;
}
const ids = (sessionId: string, slideId: string) => ({ p_session_id: sessionId, p_slide_id: slideId });
export const getDrawingState = (s: string, f: string) => call<DrawingState | null>("drawing_state", ids(s, f));
export const startDrawing = (s: string, f: string) => call<void>("drawing_start", ids(s, f));
export const stopDrawing = (s: string, f: string) => call<void>("drawing_stop", ids(s, f));
export const saveStrokes = (s: string, f: string, strokes: Stroke[]) => call<void>("drawing_save_strokes", { ...ids(s, f), p_strokes: strokes });
export const guessDrawing = (s: string, f: string, guess: string) => call<boolean>("drawing_guess", { ...ids(s, f), p_guess: guess });

export function paintStrokes(canvas: HTMLCanvasElement, strokes: Stroke[]) {
  const g = canvas.getContext("2d");
  if (!g) return;
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.lineCap = g.lineJoin = "round";
  for (const { c, w, p } of strokes) {
    g.strokeStyle = c; g.lineWidth = w; g.beginPath(); g.moveTo(p[0], p[1]);
    for (let i = 0; i < p.length; i += 2) g.lineTo(p[i], p[i + 1]);
    g.stroke();
  }
}
