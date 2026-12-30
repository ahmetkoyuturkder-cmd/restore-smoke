import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json','utf8'));
pkg.readme = readFileSync('README.md','utf8');
pkg.readmeFilename = 'README.md';
delete pkg.scripts;
function build(dir) {
  mkdirSync(dir,{recursive:true});
  mkdirSync(`${dir}/src`,{recursive:true});
  for (const path of ['src/cli.js','src/run.js','src/engines.js','LICENSE']) cpSync(path,`${dir}/${path}`);
  cpSync('reports/1.0.1',`${dir}/reports/1.0.1`,{recursive:true});
  pkg.files = ['README.md','reports/1.0.1','src/cli.js','src/run.js','src/engines.js'];
  writeFileSync(`${dir}/package.json`,JSON.stringify(pkg,null,2)+'\n');
  writeFileSync(`${dir}/README.md`,pkg.readme);
}
build('dist/main');
pkg.name = 'restore-smoke-legacy';
pkg.engines.node = '18.x || 20.x || >=22.0.0 <22.13.0';
pkg.bin = { 'restore-smoke-legacy': 'src/cli.js' };
pkg.description = 'Restore checks for older Node.js environments by Blay. SQLite requires the sqlite3 CLI.';
pkg.readme = pkg.readme
  .replace('# restore-smoke\n','# restore-smoke-legacy\n')
  .replace('The standard SQLite path uses Node.js 22.13+ with no npm dependencies.', 'Use Node 18, 20 or 22.0–22.12 on POSIX with sqlite3 3.40+ on PATH. The demo shows the modern command.')
  .replaceAll('restore-smoke --','restore-smoke-legacy --')
  .replace('npm install -g restore-smoke\n','npm install -g restore-smoke-legacy\n')
  .replace(/^node -e .*$/m,`sqlite3 backup.sqlite 'CREATE TABLE notes(id INTEGER PRIMARY KEY); INSERT INTO notes VALUES (1);'`);
build('dist/legacy');
