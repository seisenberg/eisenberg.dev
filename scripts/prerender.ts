// Renders the public page into the built index.html, so the first visit shows it at once, before
// any script has run, and React takes the markup over when the script arrives.
//
//   dist/index.html  the public page ("/"), already rendered
//   dist/app.html    the same document with an empty root: every other page (the webmail, files,
//                    codes and sign-in), which needs the script and the API anyway
//
// Run after `vite build` and `vite build --ssr src/ui/prerender.tsx` (npm run build:ui).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = path.resolve('dist');
const ssr = path.resolve('build/ssr/prerender.js');
const { render } = (await import(pathToFileURL(ssr).href)) as { render: (url: string) => string };

const shell = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
const empty = '<div id="root"></div>';
if (!shell.includes(empty)) throw new Error('dist/index.html has no empty <div id="root"></div> to fill');

const html = render('/');
if (!html.includes('Sam Eisenberg')) throw new Error('the rendered public page looks wrong');
fs.writeFileSync(path.join(dist, 'app.html'), shell);
fs.writeFileSync(path.join(dist, 'index.html'), shell.replace(empty, `<div id="root">${html}</div>`));
console.log(`prerender: index.html now holds the public page (${html.length} bytes of markup); app.html is the empty shell`);
