// Mutation run: applies each mutant of mutants.json (a single bug planted in src/summary) to a temporary copy of the
// package and runs its test suite there; a mutant the suite does not fail survived. Every mutant in the list makes
// the summary unsound or wrong, so every survivor is a gap in the tests. Not part of the default test run:
//
//   pnpm --filter @cashscript/analysis run mutants            all mutants
//   pnpm --filter @cashscript/analysis run mutants M22 B6     only these
//
// The copy is made next to the package (packages/.analysis-mutants), so that the tests that read repository
// contracts find them, and is removed afterwards.
import { execSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.resolve(packageDir, '../.analysis-mutants');
const mutants = JSON.parse(fs.readFileSync(path.join(packageDir, 'scripts/mutants.json'), 'utf8'));
const only = process.argv.slice(2);
const TIME_LIMIT_MS = 10 * 60 * 1000;

prepareCopy();
const results = [];
try {
  for (const mutant of mutants.filter((m) => !only.length || only.includes(m.id))) results.push(await run(mutant));
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
report(results);

function prepareCopy() {
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  for (const entry of ['src', 'test', 'package.json', 'vitest.config.ts', 'README.md']) {
    fs.cpSync(path.join(packageDir, entry), path.join(work, entry), { recursive: true });
  }
  fs.symlinkSync(path.join(packageDir, 'node_modules'), path.join(work, 'node_modules'), 'junction');
}

async function run(mutant) {
  restoreSources();
  for (const edit of mutant.edits) {
    const file = path.join(work, 'src/summary', edit.file);
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (!text.includes(edit.find)) return { mutant, status: 'pattern not found', detail: edit.file };
    fs.writeFileSync(file, text.replace(edit.find, edit.replace));
  }
  const vitest = path.join(work, 'node_modules/vitest/vitest.mjs');
  const env = { ...process.env, CI: '1', NO_COLOR: '1' };
  const result = await runSuite(vitest, env);
  const failing = [...new Set([...result.output.matchAll(/FAIL\s+test\/([\w.-]+)\.test\.ts/g)].map((m) => m[1]))];
  if (result.timedOut) failing.push('timed out');
  const status = result.code === 0 && !result.timedOut ? 'survived' : 'killed';
  const failingText = failing.length ? `  [${failing.join(', ')}]` : '';
  console.log(`${status === 'killed' ? 'killed  ' : 'SURVIVED'} ${mutant.id.padEnd(6)} ${mutant.name}${failingText}`);
  return { mutant, status, detail: failing.join(', ') };
}

// Runs the suite; a mutant that makes it hang is stopped at the time limit, with every process it started (the test
// workers too, which would otherwise keep running)
function runSuite(vitest, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [vitest, 'run'], { cwd: work, env });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (process.platform === 'win32') execSync(`taskkill /pid ${child.pid} /T /F`, { stdio: 'ignore' });
      else child.kill('SIGKILL');
    }, TIME_LIMIT_MS);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output, timedOut });
    });
  });
}

function restoreSources() {
  fs.rmSync(path.join(work, 'src'), { recursive: true, force: true });
  fs.cpSync(path.join(packageDir, 'src'), path.join(work, 'src'), { recursive: true });
}

// A mutant marked `equivalent` removes one of several layers that each prevent the same false claim: on its own it
// changes no output, and it is expected to survive (the mutant removing every layer is in the list too)
function report(all) {
  const killed = all.filter((r) => r.status === 'killed').length;
  const broken = all.filter((r) => r.status === 'pattern not found');
  const survived = all.filter((r) => r.status === 'survived');
  const unexpected = survived.filter((r) => !r.mutant.equivalent);
  console.log(`\n${killed} of ${all.length - broken.length} mutants killed`);
  for (const r of survived) {
    const note = r.mutant.equivalent ? ` (equivalent: ${r.mutant.equivalent})` : '';
    console.log(`  survived: ${r.mutant.id} ${r.mutant.name}${note}`);
  }
  for (const r of broken) console.log(`  pattern not found (update mutants.json): ${r.mutant.id} in ${r.detail}`);
  if (broken.length || unexpected.length) process.exitCode = 1;
}
