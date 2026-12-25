const express = require('express'), multer = require('multer'), AdmZip = require('adm-zip');
const fs = require('fs'), path = require('path'), os = require('os'), http = require('http');
const { spawn } = require('child_process'), pty = require('@lydell/node-pty'), { WebSocketServer } = require('ws');
const cf = require('cloudflared');
const CF_BIN = process.env.CLOUDFLARED_BIN || cf.bin;
const WIN = process.platform === 'win32';
if (!WIN) try { // node-pty ships this helper without the run permission on some systems
  const pre = path.join(path.dirname(require.resolve('@lydell/node-pty/package.json')), 'prebuilds');
  for (const d of fs.readdirSync(pre)) { const h = path.join(pre, d, 'spawn-helper'); if (fs.existsSync(h)) fs.chmodSync(h, 0o755); }
} catch {}
const PORT = Number(process.env.NEXNODE_PORT || 4545), ROOT = path.join(__dirname, 'projects');
fs.mkdirSync(ROOT, { recursive: true });
const app = express(), server = http.createServer(app);
const terms = {}, tunnels = {}, links = {}, notes = {};
const local = h => [`localhost:${PORT}`, `127.0.0.1:${PORT}`].includes(h);
const okOrigin = req => local(req.headers.host) && (!req.headers.origin || local(req.headers.origin.replace('http://', '')));
app.use((req, res, next) => okOrigin(req) ? next() : res.sendStatus(403));
app.use(express.json(), express.static(path.join(__dirname, 'public')));
app.use('/xterm', express.static(path.join(__dirname, 'node_modules/@xterm/xterm')));

const inside = (base, rel) => {
  const p = path.resolve(base, rel);
  if (p !== base && !p.startsWith(base + path.sep)) throw new Error('Unsafe path: ' + rel);
  return p;
};
const dirOf = id => { if (!/^[\w-]+$/.test(id)) throw new Error('Bad id'); return path.join(ROOT, id); };
function scan(base, rel = '.', depth = 0, out = []) {
  const dir = path.join(base, rel);
  let scripts = null;
  try { scripts = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))).scripts || {}; } catch {}
  let port = '';
  if (scripts) { const t = fs.readFileSync(path.join(dir, 'package.json'), 'utf8'); port = /"vite"/.test(t) ? 5173 : 3000; }
  out.push({ path: rel, port, hasPackage: !!scripts, start: scripts ? (scripts.dev ? 'npm run dev' : scripts.start ? 'npm start' : '') : '' });
  if (depth < 3) for (const e of fs.readdirSync(dir, { withFileTypes: true }))
    if (e.isDirectory() && !['node_modules', '.git', 'dist', '__MACOSX'].includes(e.name))
      scan(base, path.join(rel, e.name), depth + 1, out);
  return out;
}

const upload = multer({ dest: os.tmpdir(), preservePath: true });
app.post('/api/upload', upload.array('files', 5000), (req, res) => {
  const paths = [].concat(req.body.paths || []);
  if (!req.files?.length) throw new Error('That folder or zip has no files');
  if (!paths.length && !/\.zip$/i.test(req.files[0].originalname)) throw new Error('Choose a .zip file');
  const raw = paths.length ? paths[0].split('/')[0] : req.files[0].originalname.replace(/\.zip$/i, '');
  const clean = raw.replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '') || 'project';
  let id = clean;
  for (let n = 2; fs.existsSync(dirOf(id)); n++) id = `${clean}-${n}`;
  const files = path.join(dirOf(id), 'files');
  fs.mkdirSync(files, { recursive: true });
  req.files.forEach((f, i) => {
    if (!paths.length && /\.zip$/i.test(f.originalname)) {
      fs.copyFileSync(f.path, path.join(dirOf(id), 'upload.zip'));
      for (const e of new AdmZip(f.path).getEntries()) {
        if (e.isDirectory || /(^|\/)(node_modules|__MACOSX)\//.test(e.entryName)) continue;
        const to = inside(files, e.entryName);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.writeFileSync(to, e.getData());
      }
    } else {
      const to = inside(files, paths[i].split('/').slice(1).join('/'));
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(f.path, to);
    }
    fs.unlinkSync(f.path);
  });
  res.json({ id });
});
const view = id => {
  let services = null;
  try { services = JSON.parse(fs.readFileSync(path.join(ROOT, id, 'config.json'))).services; } catch {}
  const all = scan(path.join(ROOT, id, 'files')), pk = all.filter(f => f.hasPackage);
  return { id, services, folders: all, suggested: (pk.length ? pk : all.slice(0, 1)).map(f => ({ folder: f.path,
    install: f.hasPackage ? 'npm install' : '', start: f.start, port: f.port || '', public: true })),
    live: Object.keys(terms).filter(k => k.startsWith(id + ':')).map(key => ({ key, name: terms[key].name, url: links[key] || '', note: notes[key] || '' })) };
};
app.get('/api/projects', (req, res) => res.json(fs.readdirSync(ROOT).map(view)));

function openTerm(key, cwd) {
  if (terms[key]) return terms[key];
  const p = pty.spawn(WIN ? 'cmd.exe' : process.env.SHELL || 'bash', [], { cwd, env: process.env, cols: 100, rows: 24 });
  const t = terms[key] = { p, log: '', clients: new Set() };
  t.send = d => { t.log = (t.log + d).slice(-100000); t.clients.forEach(c => c.send(d)); };
  p.onData(t.send);
  p.onExit(() => { if (terms[key] !== t) return; t.send('\r\n[terminal closed]\r\n'); delete terms[key]; });
  return t;
}
function stop(key) {
  tunnels[key]?.kill(); delete tunnels[key]; delete links[key]; delete notes[key];
  const t = terms[key];
  if (!t) return;
  delete terms[key];
  t.clients.forEach(c => c.close());
  try { if (!WIN) process.kill(-t.p.pid, 'SIGHUP'); } catch {}
  t.p.kill();
}
// Runs in the background so the app starts at once and the link appears when ready
async function tunnel(key, port) {
  const owner = terms[key];
  notes[key] = 'Getting public link…';
  try {
    if (!fs.existsSync(CF_BIN)) await cf.install(CF_BIN);
    if (terms[key] !== owner) return;
    const c = tunnels[key] = spawn(CF_BIN, ['tunnel', '--url', `http://localhost:${port}`]);
    const fail = why => { if (tunnels[key] === c && !links[key]) notes[key] = 'No public link: ' + why; };
    const timer = setTimeout(() => fail('Cloudflare did not answer. Press Run to retry'), 30000);
    c.stderr.on('data', d => {
      const m = String(d).match(/https:\/\/(?!api\.)[\w-]+\.trycloudflare\.com/);
      if (m && tunnels[key] === c) { clearTimeout(timer); links[key] = m[0]; notes[key] = ''; }
    });
    c.on('error', e => fail(e.message));
    c.on('exit', () => { clearTimeout(timer); fail('the tunnel closed. Press Run to retry'); if (tunnels[key] === c) delete links[key]; });
  } catch (e) { if (terms[key] === owner) notes[key] = 'No public link: ' + e.message; }
}
function patchVite(cwd) {
  let pkg = {};
  try { pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'))); } catch { return ''; }
  const name = ['js', 'ts', 'mjs', 'mts', 'cjs', 'cts'].map(x => 'vite.config.' + x).find(n => fs.existsSync(path.join(cwd, n)));
  if (!name && !pkg.dependencies?.vite && !pkg.devDependencies?.vite) return '';
  const hosts = "allowedHosts: ['.trycloudflare.com'],";
  if (!name) { fs.writeFileSync(path.join(cwd, 'vite.config.js'), `export default { server: { ${hosts} } };\n`); return 'Created vite.config.js'; }
  const file = path.join(cwd, name), src = fs.readFileSync(file, 'utf8');
  if (src.includes('allowedHosts')) return `${name} already sets allowedHosts. Check it allows .trycloudflare.com`;
  let out = src.replace(/\bserver\s*:\s*\{/, m => `${m} ${hosts}`);
  if (out === src) out = src.replace(/(defineConfig\(\s*\{|export default\s*\{)/, m => `${m}\n  server: { ${hosts} },`);
  if (out === src) return `Could not edit ${name}. Add server.${hosts} yourself`;
  fs.writeFileSync(file + '.bak', src); fs.writeFileSync(file, out);
  return `Updated ${name}`;
}
const list = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean);

const stopAll = id => Object.keys(terms).filter(k => k.startsWith(id + ':')).forEach(stop);
app.post('/api/projects/:id/run', (req, res) => {
  const id = req.params.id, base = dirOf(id), { services } = req.body;
  for (const s of services) {
    if (s.public && !(+s.port > 0 && +s.port < 65536)) throw new Error(`Enter a port for "${s.folder}" or untick Public link`);
    if (+s.port === PORT) throw new Error('That port belongs to nexnode. Use another');
    if (!list(s.install).length && !list(s.start).length) throw new Error(`Enter a command for "${s.folder}"`);
  }
  fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify({ services }, null, 2));
  stopAll(id);
  services.forEach((s, i) => {
    const key = `${id}:${i}`, cwd = inside(path.join(base, 'files'), s.folder), t = openTerm(key, cwd);
    t.name = s.folder === '.' ? 'main' : s.folder;
    if (s.public) { const note = patchVite(cwd); if (note) t.send(`\r\n[nexnode] ${note}\r\n`); tunnel(key, +s.port); }
    t.p.write([...list(s.install), ...list(s.start)].join(' && ') + '\r');
  });
  res.json(view(id));
});
app.post('/api/projects/:id/term', (req, res) => {
  const key = `${req.params.id}:x${Date.now()}`;
  openTerm(key, path.join(dirOf(req.params.id), 'files')).name = 'shell';
  res.json({ key });
});
app.post('/api/close', (req, res) => { stop(req.body.key); res.json({}); });
app.post('/api/projects/:id/stop', (req, res) => { stopAll(req.params.id); res.json({}); });
app.delete('/api/projects/:id', (req, res) => {
  stopAll(req.params.id);
  fs.rmSync(dirOf(req.params.id), { recursive: true, force: true, maxRetries: 5 });
  res.json({});
});
app.use((err, req, res, next) => res.status(400).json({ error: err.message }));
process.on('SIGINT', () => { Object.keys(terms).forEach(stop); process.exit(); });

new WebSocketServer({ server, verifyClient: ({ req }) => okOrigin(req) }).on('connection', (ws, req) => {
  const t = terms[new URL(req.url, 'http://x').searchParams.get('key')];
  if (!t) return ws.close();
  t.clients.add(ws); ws.send(t.log);
  ws.on('message', d => t.p.write(String(d)));
  ws.on('close', () => t.clients.delete(ws));
});
server.listen(PORT, '127.0.0.1', () => console.log(`nexnode v0.1: http://localhost:${PORT}`));
