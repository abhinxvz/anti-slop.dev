'use strict';

const fs = require('node:fs');
const path = require('node:path');

const packageRoot = path.resolve(__dirname, '..');
const publicPackageName = '@sahil390/antislop-dev';
const stagingPath = process.argv[2];
if (!stagingPath) {
  throw new Error('Usage: node scripts/stage-release.cjs <empty-staging-directory>');
}

const stagingDir = path.resolve(stagingPath);
if (fs.existsSync(stagingDir) && fs.readdirSync(stagingDir).length > 0) {
  throw new Error(`Release staging directory must be empty: ${stagingDir}`);
}

const internalManifest = JSON.parse(
  fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf-8')
);
if (internalManifest.name !== '@anti-slop/npm-package') {
  throw new Error(`Unexpected internal workspace identity: ${internalManifest.name}`);
}
const cliSource = fs.readFileSync(path.join(packageRoot, 'src', 'cli.ts'), 'utf-8');
const cliVersion = cliSource.match(/\.version\('([^']+)'\)/)?.[1];
if (!cliVersion || cliVersion !== internalManifest.version) {
  throw new Error(
    `Package and CLI versions must match (package ${internalManifest.version}, CLI ${cliVersion ?? 'missing'}).`
  );
}

const requiredFiles = [
  'dist/cli.js',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/node_modules/@anti-slop/shared/package.json',
  'dist/node_modules/@anti-slop/shared/index.d.ts',
  'dist/extension-ai/gemini-client.js',
  'dist/ai/refactor-prompt.json',
  'dist/validation/run-command-tree.cjs',
  'dist/rules/contextual-kb004.json',
  'dist/rules/structural-v0.2.json',
  'dist/workers/worker.js',
  'README.md',
];
for (const relativePath of requiredFiles) {
  if (!fs.existsSync(path.join(packageRoot, relativePath))) {
    throw new Error(`Required release asset is missing: ${relativePath}`);
  }
}
const readme = fs.readFileSync(path.join(packageRoot, 'README.md'), 'utf-8');
if (!readme.includes(`npm install -g ${publicPackageName}`)) {
  throw new Error('README installation command does not match the public package name.');
}

fs.mkdirSync(stagingDir, { recursive: true });
fs.cpSync(path.join(packageRoot, 'dist'), path.join(stagingDir, 'dist'), {
  recursive: true,
  filter: (source) => !source.endsWith('.map'),
});
fs.copyFileSync(
  path.join(packageRoot, 'README.md'),
  path.join(stagingDir, 'README.md')
);

const publicManifest = {
  name: publicPackageName,
  version: internalManifest.version,
  description: internalManifest.description,
  bin: internalManifest.bin,
  main: internalManifest.main,
  types: internalManifest.types,
  files: ['dist', 'README.md'],
  engines: internalManifest.engines,
  dependencies: internalManifest.dependencies,
};
fs.writeFileSync(
  path.join(stagingDir, 'package.json'),
  `${JSON.stringify(publicManifest, null, 2)}\n`,
  'utf-8'
);

process.stdout.write(
  `Staged ${publicManifest.name}@${publicManifest.version} at ${stagingDir}\n`
);
