// Dark or light before the first paint, from the system setting. A file of its own because the
// Content-Security-Policy allows no inline script. src/ui/main.tsx keeps it in step afterwards.
document.documentElement.classList.toggle("dark", window.matchMedia("(prefers-color-scheme: dark)").matches);
