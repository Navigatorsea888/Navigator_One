// Runs the API server and the Vite dev server together: `npm run dev`
import { spawn } from 'node:child_process';
// the web dev server proxies /api to the API port
const env = { ...process.env, API_PORT: process.env.API_PORT || process.env.PORT || '4000' };
const run = (name, args) => {
  const p = spawn('npm', args, { stdio: 'inherit', env, shell: process.platform === 'win32' });
  p.on('exit', (code) => { console.log(`[${name}] exited (${code})`); process.exit(code ?? 0); });
  return p;
};
const procs = [run('server', ['run', 'dev', '-w', 'server']), run('web', ['run', 'dev', '-w', 'web'])];
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const p of procs) p.kill(sig); });
