import { StrictMode } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import "./index.css";
import { App, newQueryClient } from "./app";

// Follow the system appearance, like a native app. (public/theme.js sets it before the first
// paint; this keeps it in step when the system switches.)
const media = window.matchMedia("(prefers-color-scheme: dark)");
const syncTheme = () => document.documentElement.classList.toggle("dark", media.matches);
syncTheme();
media.addEventListener("change", syncTheme);

const root = document.getElementById("root")!;
const tree = (
  <StrictMode>
    <BrowserRouter>
      <App queryClient={newQueryClient()} />
    </BrowserRouter>
  </StrictMode>
);
// index.html holds the public page already rendered at build time (scripts/prerender.ts): React
// takes that markup over instead of drawing it again. Every other page (app.html) starts empty.
if (root.hasChildNodes()) hydrateRoot(root, tree);
else createRoot(root).render(tree);
