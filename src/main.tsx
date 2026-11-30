import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";

// `?session=<id>` opens another session with its own saved layout.
const session = new URLSearchParams(window.location.search).get("session") || "demo";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App session={session} />
  </StrictMode>,
);
