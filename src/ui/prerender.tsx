import { StrictMode } from "react";
import { renderToString } from "react-dom/server";
import { StaticRouter } from "react-router";
import { App, newQueryClient } from "./app";

/** The page at `url` as HTML, for the build (scripts/prerender.ts). Same tree as main.tsx. */
export function render(url: string): string {
  return renderToString(
    <StrictMode>
      <StaticRouter location={url}>
        <App queryClient={newQueryClient()} />
      </StaticRouter>
    </StrictMode>,
  );
}
