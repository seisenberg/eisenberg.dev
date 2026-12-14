import { Suspense, lazy } from "react";
import { Navigate, Route, Routes } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import Portfolio from "./pages/portfolio";

// The routes, shared by the browser (main.tsx) and the build-time render of the public page
// (prerender.tsx): both must produce the same tree, or the browser cannot take the page over.

// The private area is a separate chunk: visitors to the public page never download it.
const Login = lazy(() => import("./pages/login"));
const PrivateArea = lazy(() => import("./pages/private-area"));

export function newQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 10_000,
        // Retry network and server errors, never 4xx.
        retry: (count, error) => {
          const status = (error as { status?: number }).status ?? 0;
          return count < 2 && (status === 0 || status >= 500);
        },
      },
    },
  });
}

export function App({ queryClient }: { queryClient: QueryClient }) {
  return (
    <QueryClientProvider client={queryClient}>
      <Suspense fallback={null}>
        <Routes>
          <Route path="/" element={<Portfolio />} />
          <Route path="/login" element={<Login />} />
          <Route path="/mail/*" element={<PrivateArea section="mail" />} />
          <Route path="/people/*" element={<PrivateArea section="people" />} />
          <Route path="/files" element={<PrivateArea section="files" />} />
          <Route path="/codes" element={<PrivateArea section="codes" />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </QueryClientProvider>
  );
}
