import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@mye/ui/tokens.css";
import "@mye/ui/components.css";
import { App } from "./app/App";

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
