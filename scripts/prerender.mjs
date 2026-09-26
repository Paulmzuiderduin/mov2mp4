import { createServer } from 'vite';
import { renderToString } from 'react-dom/server';
import { createElement } from 'react';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
// Give Vite an unbound server so this build-only render never opens a port.
const httpServer = createHttpServer();
const server = await createServer({ server: { middlewareMode: true, hmr: {server: httpServer}, watch: null }, appType: 'custom' });
try {
  const { default: App } = await server.ssrLoadModule('/src/App.jsx');
  const html = await readFile('dist/index.html', 'utf8');
  await writeFile('dist/index.html', html.replace('<div id="root"></div>', `<div id="root">${renderToString(createElement(App))}</div>`));
} finally {
  await server.close();
}
