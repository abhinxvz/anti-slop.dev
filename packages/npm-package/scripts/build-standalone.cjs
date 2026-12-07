'use strict';

const fs = require('node:fs');
const path = require('node:path');
const packageRoot = path.resolve(__dirname, '..');
let esbuild;
try {
  esbuild = require('esbuild');
} catch {
  const candidates = [
    path.resolve(packageRoot, '..', '..', 'node_modules', 'vite-node', 'node_modules', 'esbuild'),
    path.resolve(packageRoot, '..', '..', 'node_modules', 'vitest', 'node_modules', 'esbuild'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      esbuild = require(candidate);
      break;
    }
  }
}
if (!esbuild) {
  throw new Error('Standalone build requires esbuild (install it as a devDependency).');
}
const distDir = path.join(packageRoot, 'dist');

fs.mkdirSync(distDir, { recursive: true });
const distRulesDir = path.join(distDir, 'rules');
fs.mkdirSync(distRulesDir, { recursive: true });
for (const asset of ['contextual-kb004.json', 'structural-v0.2.json']) {
  const source = path.join(packageRoot, 'rules', asset);
  if (fs.existsSync(source)) {
    fs.copyFileSync(source, path.join(distRulesDir, asset));
  }
  const distValidationDir = path.join(distDir, 'validation');
  fs.mkdirSync(distValidationDir, { recursive: true });
  const supervisorSource = path.join(packageRoot, 'scripts', 'run-command-tree.cjs');
  if (fs.existsSync(supervisorSource)) {
    fs.copyFileSync(supervisorSource, path.join(distValidationDir, 'run-command-tree.cjs'));
  }
}

for (const entry of ['index.ts', 'cli.ts']) {
  const output = entry === 'index.ts' ? 'index.js' : 'cli.js';
  esbuild.buildSync({
    entryPoints: [path.join(packageRoot, 'src', entry)],
    outfile: path.join(distDir, output),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: true,
    external: ['@swc/core', '@google/genai', '@napi-rs/keyring'],
  });
}

const contextualPack = JSON.parse(fs.readFileSync(path.join(distRulesDir, 'contextual-kb004.json'), 'utf-8'));
const structuralPack = JSON.parse(fs.readFileSync(path.join(distRulesDir, 'structural-v0.2.json'), 'utf-8'));
for (const outputName of ['index.js', 'cli.js']) {
  const outputPath = path.join(distDir, outputName);
  let output = fs.readFileSync(outputPath, 'utf-8');
  output = output.replace(
    /function getBundledContextualRulePackData\(\) \{\n[\s\S]*?\n\}/,
    `function getBundledContextualRulePackData() {\n  return ${JSON.stringify(contextualPack)};\n}`
  );
  output = output.replace(
    /function getBundledStructuralRulePackData\(\) \{\n[\s\S]*?\n\}/,
    `function getBundledStructuralRulePackData() {\n  return ${JSON.stringify(structuralPack)};\n}`
  );
  fs.writeFileSync(outputPath, output, 'utf-8');
}

const packageRulesDir = path.join(packageRoot, 'rules');
fs.mkdirSync(packageRulesDir, { recursive: true });
for (const asset of ['contextual-kb004.json', 'structural-v0.2.json']) {
  const source = path.join(distDir, 'rules', asset);
  if (fs.existsSync(source)) {
    fs.copyFileSync(source, path.join(packageRulesDir, asset));
  }
}

const vendorPackageDir = path.join(distDir, 'node_modules', '@anti-slop', 'shared');
fs.mkdirSync(vendorPackageDir, { recursive: true });

const sharedDistDir = path.resolve(packageRoot, '..', 'shared', 'dist');
if (fs.existsSync(sharedDistDir)) {
  fs.cpSync(sharedDistDir, vendorPackageDir, { recursive: true });
}

if (!fs.existsSync(path.join(vendorPackageDir, 'dist'))) {
  fs.mkdirSync(path.join(vendorPackageDir, 'dist'), { recursive: true });
}

const declarationManifest = {
  name: '@anti-slop/shared',
  version: '0.3.0',
  types: 'index.d.ts',
};
fs.writeFileSync(
  path.join(vendorPackageDir, 'package.json'),
  JSON.stringify(declarationManifest, null, 2),
  'utf-8'
);
