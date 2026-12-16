type Pin = { x: number; y: number };
export type KindValue = string | number | string[] | Pin | null;

export function QuizKindInput({ content, value, onChange, disabled }: { content: Record<string, unknown>; value: KindValue; onChange: (v: KindValue) => void; disabled: boolean }) {
  const kind = content.quizKind;
  const options = Array.isArray(content.options) ? content.options.map(String) : [];
  if (kind === "type") return <input className="text-input" aria-label="Deine Antwort" maxLength={80} disabled={disabled} value={typeof value === "string" ? value : ""} onChange={(e) => onChange(e.target.value || null)} />;
  if (kind === "slider") {
    const min = Number(content.min ?? 0), max = Number(content.max ?? 100);
    return <label><strong>{typeof value === "number" ? value : "Schiebe zum Wählen"}</strong><input type="range" style={{ width: "100%" }} min={min} max={max} disabled={disabled} value={typeof value === "number" ? value : (min + max) / 2} onChange={(e) => onChange(Number(e.target.value))} /></label>;
  }
  if (kind === "puzzle") {
    const picked = Array.isArray(value) ? value : [];
    return <div className="kahoot-choice-list"><p>Tippe in der richtigen Reihenfolge.</p>{options.map((o, i) => <button type="button" className="button button-secondary" key={i} disabled={disabled} aria-pressed={picked.includes(o)} onClick={() => onChange(picked.includes(o) ? picked.filter((p) => p !== o) : [...picked, o])}>{picked.includes(o) ? `${picked.indexOf(o) + 1}. ` : ""}{o}</button>)}</div>;
  }
  const pin = value && typeof value === "object" && !Array.isArray(value) ? value : null;
  return <div style={{ position: "relative" }}>
    <img src={String(content.pinImage ?? "")} alt="Setze deinen Pin auf dieses Bild" style={{ width: "100%", display: "block" }} onClick={(e) => { if (disabled) return; const b = e.currentTarget.getBoundingClientRect(); onChange({ x: (e.clientX - b.left) / b.width * 100, y: (e.clientY - b.top) / b.height * 100 }); }} />
    {pin && <span aria-hidden="true" style={{ position: "absolute", left: `${pin.x}%`, top: `${pin.y}%`, transform: "translate(-50%,-100%)", fontSize: 28 }}>📍</span>}
  </div>;
}
