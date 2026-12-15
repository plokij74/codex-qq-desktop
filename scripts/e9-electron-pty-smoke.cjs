'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const electronBinary = require('electron');
const repoRoot = path.resolve(__dirname, '..');
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'e9-electron-smoke-'));

const smokeEntry = path.join(tempUserData, 'smoke-main.js');
fs.writeFileSync(smokeEntry, `
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
app.setPath('userData', ${JSON.stringify(tempUserData)});

// Load real app main module
require(${JSON.stringify(path.join(repoRoot, 'src', 'main.js'))});

app.whenReady().then(async () => {
  const waitWin = () => new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      const wins = BrowserWindow.getAllWindows();
      if (wins.length > 0) return resolve(wins[0]);
      if (Date.now() - start > 15000) return reject(new Error('No BrowserWindow created'));
      setTimeout(check, 100);
    };
    check();
  });
  try {
    const win = await waitWin();
    const consoleErrors = [];
    win.webContents.on('console-message', (_e, level, msg) => {
      if (level >= 3) consoleErrors.push(msg);
    });
    if (win.webContents.isLoading()) {
      await new Promise((r) => win.webContents.once('did-finish-load', r));
    }
    await new Promise((r) => setTimeout(r, 600));
    const report = await win.webContents.executeJavaScript(\`
      (async () => {
        const hasPtyApi = Boolean(window.codex && window.codex.pty && Object.isFrozen(window.codex.pty));
        const hasElements = Boolean(
          document.getElementById('terminal-panel') &&
          document.getElementById('pty-screen') &&
          document.getElementById('pty-mode-select') &&
          document.getElementById('pty-shell-select') &&
          document.getElementById('pty-paste-modal') &&
          document.getElementById('btn-term-mode-pty') &&
          document.getElementById('btn-term-mode-oneshot')
        );
        const listRes = await window.codex.pty.list({});
        const disabledCreateRes = await window.codex.pty.create({
          sessionId: 'smoke-s1',
          projectId: 'smoke-p1',
          projectPath: ${JSON.stringify(repoRoot)},
        });
        return { hasPtyApi, hasElements, listRes, disabledCreateRes };
      })()
    \`);
    console.log('E9_SMOKE_RESULT:' + JSON.stringify({ ...report, consoleErrors }));
    app.quit();
  } catch (err) {
    console.error('E9_SMOKE_ERROR:', err);
    process.exitCode = 1;
    app.quit();
  }
});
`, 'utf8');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const child = spawn(electronBinary, [smokeEntry], {
  cwd: repoRoot,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});

let stdout = '';
let stderr = '';
child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

const timer = setTimeout(() => {
  try { child.kill(); } catch {}
  console.error('Electron smoke timed out');
  process.exit(1);
}, 25000);

child.on('close', (code) => {
  clearTimeout(timer);
  try { fs.rmSync(tempUserData, { recursive: true, force: true }); } catch {}
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith('E9_SMOKE_RESULT:'));
  if (!line) {
    console.error('Missing E9_SMOKE_RESULT. Exit code:', code);
    console.error('STDOUT:', stdout);
    console.error('STDERR:', stderr);
    process.exit(1);
  }
  const result = JSON.parse(line.slice('E9_SMOKE_RESULT:'.length));
  console.log(JSON.stringify(result, null, 2));
  if (
    !result.hasPtyApi ||
    !result.hasElements ||
    result.listRes?.ok !== true ||
    !Array.isArray(result.listRes?.items) ||
    result.disabledCreateRes?.ok !== false ||
    result.disabledCreateRes?.code !== 'PTY_DISABLED' ||
    (result.consoleErrors && result.consoleErrors.length > 0)
  ) {
    console.error('Electron smoke assertions failed');
    process.exit(1);
  }
  console.log('E9 Electron smoke PASSED');
});
