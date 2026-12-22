import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./styles.css";
import "./design.css";
import "./stage.css";

const rootElement = document.getElementById("root");

if (!rootElement) {
  throw new Error("PLEXIA Connect konnte nicht gestartet werden: Das Root-Element fehlt.");
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
