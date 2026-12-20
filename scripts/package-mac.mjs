#!/usr/bin/env node
/**
 * Native macOS Crew.app Packager (zero extra npm dependencies).
 *
 * Uses Node.js built-ins plus native macOS tooling (`cp`, `qlmanage`, `sips`,
 * `iconutil`, `plutil`, `xattr`, `codesign`) to assemble a self-contained,
 * ad-hoc signed `release/Crew.app` bundle from `node_modules/electron/dist/Electron.app`
 * and the compiled `dist/` + `public/` production artifacts.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const APP_NAME = 'Crew';
const BUNDLE_ID = 'dev.crew.desktop';
const ICON_FILE = 'Crew.icns';

const ICONSET_ENTRIES = [
  { filename: 'icon_16x16.png', size: 16 },
  { filename: 'icon_16x16@2x.png', size: 32 },
  { filename: 'icon_32x32.png', size: 32 },
  { filename: 'icon_32x32@2x.png', size: 64 },
  { filename: 'icon_128x128.png', size: 128 },
  { filename: 'icon_128x128@2x.png', size: 256 },
  { filename: 'icon_256x256.png', size: 256 },
  { filename: 'icon_256x256@2x.png', size: 512 },
  { filename: 'icon_512x512.png', size: 512 },
  { filename: 'icon_512x512@2x.png', size: 1024 },
];

const HELPER_VARIANTS = [
  { suffix: '', idSuffix: 'helper' },
  { suffix: ' (GPU)', idSuffix: 'helper.gpu' },
  { suffix: ' (Plugin)', idSuffix: 'helper.plugin' },
  { suffix: ' (Renderer)', idSuffix: 'helper.renderer' },
];

function fail(message) {
  console.error(`[package:mac] Error: ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  try {
    return execFileSync(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      fail(`Required macOS tool "${command}" was not found on PATH.`);
    }
    const stderr = typeof err?.stderr === 'string' ? err.stderr.trim() : '';
    const stdout = typeof err?.stdout === 'string' ? err.stdout.trim() : '';
    const detail = [stderr, stdout].filter(Boolean).join('\n') || err?.message || String(err);
    fail(`Command failed: ${command} ${args.join(' ')}\n${detail}`);
  }
}

function plutilSetString(plistPath, key, value) {
  run('plutil', ['-replace', key, '-string', String(value), plistPath]);
}

function plutilRemoveIfPresent(plistPath, key) {
  try {
    execFileSync('plutil', ['-extract', key, 'raw', plistPath], {
      stdio: 'ignore',
    });
  } catch {
    return;
  }
  run('plutil', ['-remove', key, plistPath]);
}

function readJsonFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    fail(`Unable to read ${path.relative(ROOT_DIR, filePath)}: ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    fail(`Invalid JSON in ${path.relative(ROOT_DIR, filePath)}: ${err.message}`);
  }
}

/**
 * Generates `Crew.icns` from `public/brand/crew-logo-mark.svg` using QuickLook,
 * `sips`, and `iconutil` inside an isolated temporary directory.
 */
function buildMacIcon(svgPath, outputIcnsPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-icns-'));
  try {
    run('qlmanage', ['-t', '-s', '1024', '-o', tmpDir, svgPath]);

    const expectedPng = path.join(tmpDir, `${path.basename(svgPath)}.png`);
    let masterPng = expectedPng;
    if (!fs.existsSync(masterPng)) {
      const pngCandidate = fs
        .readdirSync(tmpDir)
        .find((entry) => entry.toLowerCase().endsWith('.png'));
      if (!pngCandidate) {
        fail(`qlmanage did not produce a PNG thumbnail for ${path.relative(ROOT_DIR, svgPath)}.`);
      }
      masterPng = path.join(tmpDir, pngCandidate);
    }

    const iconsetDir = path.join(tmpDir, `${APP_NAME}.iconset`);
    fs.mkdirSync(iconsetDir, { recursive: true });

    for (const { filename, size } of ICONSET_ENTRIES) {
      const targetPng = path.join(iconsetDir, filename);
      run('sips', ['-z', String(size), String(size), masterPng, '--out', targetPng]);
    }

    run('iconutil', ['-c', 'icns', iconsetDir, '-o', outputIcnsPath]);

    if (!fs.existsSync(outputIcnsPath) || fs.statSync(outputIcnsPath).size === 0) {
      fail(`iconutil did not produce a valid icon at ${outputIcnsPath}.`);
    }
    return fs.statSync(outputIcnsPath).size;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Recursively copies a runtime npm package and any transitive `dependencies`
 * (plus any installed `optionalDependencies`) from `node_modules/` into the
 * packaged `Contents/Resources/app/node_modules/` directory.
 */
function copyRuntimePackage(packageName, srcNodeModulesDir, destNodeModulesDir, visited = new Set()) {
  if (visited.has(packageName)) return;
  visited.add(packageName);

  const srcPkgDir = path.join(srcNodeModulesDir, ...packageName.split('/'));
  const srcPkgJsonPath = path.join(srcPkgDir, 'package.json');
  if (!fs.existsSync(srcPkgJsonPath)) {
    fail(
      `Missing runtime dependency "${packageName}" in node_modules/. Run "npm install" before packaging.`,
    );
  }

  const destPkgDir = path.join(destNodeModulesDir, ...packageName.split('/'));
  fs.mkdirSync(path.dirname(destPkgDir), { recursive: true });
  fs.cpSync(srcPkgDir, destPkgDir, { recursive: true, dereference: false });

  const depPkg = readJsonFile(srcPkgJsonPath);
  const runtimeDeps = Object.keys(depPkg.dependencies ?? {});
  for (const depName of runtimeDeps) {
    const nestedPkgJson = path.join(srcPkgDir, 'node_modules', ...depName.split('/'), 'package.json');
    if (fs.existsSync(nestedPkgJson)) continue;
    copyRuntimePackage(depName, srcNodeModulesDir, destNodeModulesDir, visited);
  }

  const optionalDeps = Object.keys(depPkg.optionalDependencies ?? {});
  for (const optName of optionalDeps) {
    const nestedOptJson = path.join(srcPkgDir, 'node_modules', ...optName.split('/'), 'package.json');
    if (fs.existsSync(nestedOptJson)) continue;
    const optPkgJson = path.join(srcNodeModulesDir, ...optName.split('/'), 'package.json');
    if (fs.existsSync(optPkgJson)) {
      copyRuntimePackage(optName, srcNodeModulesDir, destNodeModulesDir, visited);
    }
  }
}

/**
 * Renames the four Electron Helper bundles in `Contents/Frameworks/` so Electron's
 * macOS child-process helper resolution matches `CFBundleName` / `CFBundleExecutable` ("Crew").
 */
function rebrandHelperBundles(frameworksDir) {
  let renamedCount = 0;

  for (const { suffix, idSuffix } of HELPER_VARIANTS) {
    const oldHelperName = `Electron Helper${suffix}`;
    const newHelperName = `${APP_NAME} Helper${suffix}`;
    const oldBundlePath = path.join(frameworksDir, `${oldHelperName}.app`);
    const newBundlePath = path.join(frameworksDir, `${newHelperName}.app`);

    if (!fs.existsSync(oldBundlePath)) continue;

    const oldExecPath = path.join(oldBundlePath, 'Contents', 'MacOS', oldHelperName);
    const newExecPath = path.join(oldBundlePath, 'Contents', 'MacOS', newHelperName);
    if (fs.existsSync(oldExecPath)) {
      fs.renameSync(oldExecPath, newExecPath);
    }

    const helperPlistPath = path.join(oldBundlePath, 'Contents', 'Info.plist');
    if (fs.existsSync(helperPlistPath)) {
      plutilSetString(helperPlistPath, 'CFBundleName', newHelperName);
      plutilSetString(helperPlistPath, 'CFBundleDisplayName', newHelperName);
      plutilSetString(helperPlistPath, 'CFBundleExecutable', newHelperName);
      plutilSetString(helperPlistPath, 'CFBundleIdentifier', `${BUNDLE_ID}.${idSuffix}`);
      run('plutil', ['-lint', helperPlistPath]);
    }

    fs.renameSync(oldBundlePath, newBundlePath);
    renamedCount++;
  }

  return renamedCount;
}

/**
 * Computes actual on-disk byte size of a directory tree without following symlinks
 * (important for macOS `.framework` version symlinks).
 */
function getDirectorySizeBytes(dirPath) {
  let total = 0;
  const stack = [dirPath];

  while (stack.length > 0) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      const stat = fs.lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        total += stat.size;
      } else if (stat.isDirectory()) {
        stack.push(fullPath);
      } else {
        total += stat.size;
      }
    }
  }

  return total;
}

function main() {
  // 1. Platform & preflight checks
  if (process.platform !== 'darwin') {
    fail(`macOS packaging requires darwin (current platform: ${process.platform}).`);
  }

  const pkgPath = path.join(ROOT_DIR, 'package.json');
  const pkg = readJsonFile(pkgPath);
  const appVersion = typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.1.0';
  const mainEntry =
    typeof pkg.main === 'string' && pkg.main.trim() ? pkg.main.trim() : 'dist/desktop/main.cjs';
  const mainDir = path.dirname(mainEntry);

  const electronAppPath = path.join(ROOT_DIR, 'node_modules', 'electron', 'dist', 'Electron.app');
  if (!fs.existsSync(electronAppPath)) {
    fail(
      `Electron runtime not found at ${path.relative(ROOT_DIR, electronAppPath)}. Run "npm install" first.`,
    );
  }

  const requiredArtifacts = [
    mainEntry,
    path.join(mainDir, 'preload.cjs'),
    path.join('dist', 'renderer', 'index.html'),
  ];
  if (fs.existsSync(path.join(ROOT_DIR, 'src', 'desktop', 'pty-bridge.py'))) {
    requiredArtifacts.push(path.join(mainDir, 'pty-bridge.py'));
  }

  const missingArtifacts = requiredArtifacts.filter(
    (relPath) => !fs.existsSync(path.join(ROOT_DIR, relPath)),
  );
  if (missingArtifacts.length > 0) {
    fail(
      `Missing compiled build artifacts:\n  - ${missingArtifacts.join('\n  - ')}\nRun "npm run build" before packaging.`,
    );
  }

  const svgIconPath = path.join(ROOT_DIR, 'public', 'brand', 'crew-logo-mark.svg');
  if (!fs.existsSync(svgIconPath)) {
    fail(`Brand icon SVG not found at ${path.relative(ROOT_DIR, svgIconPath)}.`);
  }

  const srcNodeModulesDir = path.join(ROOT_DIR, 'node_modules');
  if (!fs.existsSync(path.join(srcNodeModulesDir, 'ws', 'package.json'))) {
    fail('Missing runtime dependency node_modules/ws. Run "npm install" first.');
  }

  // 2. Clean rebuild of release/Crew.app
  const releaseDir = path.join(ROOT_DIR, 'release');
  const appBundlePath = path.join(releaseDir, `${APP_NAME}.app`);
  const contentsDir = path.join(appBundlePath, 'Contents');
  const macosDir = path.join(contentsDir, 'MacOS');
  const resourcesDir = path.join(contentsDir, 'Resources');
  const frameworksDir = path.join(contentsDir, 'Frameworks');
  const infoPlistPath = path.join(contentsDir, 'Info.plist');
  const appPayloadDir = path.join(resourcesDir, 'app');

  fs.mkdirSync(releaseDir, { recursive: true });
  fs.rmSync(appBundlePath, { recursive: true, force: true });

  console.log(`[package:mac] Copying Electron.app -> ${path.relative(ROOT_DIR, appBundlePath)}...`);
  run('cp', ['-Rp', electronAppPath, appBundlePath]);

  // 3. Compile Crew.icns from public/brand/crew-logo-mark.svg
  const icnsOutputPath = path.join(resourcesDir, ICON_FILE);
  console.log(`[package:mac] Generating ${ICON_FILE} from public/brand/crew-logo-mark.svg...`);
  const icnsBytes = buildMacIcon(svgIconPath, icnsOutputPath);

  // Remove stock Electron icon & default_app.asar
  fs.rmSync(path.join(resourcesDir, 'electron.icns'), { force: true });
  fs.rmSync(path.join(resourcesDir, 'default_app.asar'), { force: true });

  // 4. Assemble production app payload under Contents/Resources/app/
  console.log('[package:mac] Copying production payload into Contents/Resources/app/...');
  fs.mkdirSync(appPayloadDir, { recursive: true });

  const prodDependencies = {};
  if (pkg.dependencies?.ws) {
    prodDependencies.ws = pkg.dependencies.ws;
  }

  const prodPackageJson = {
    name: pkg.name || 'crew-workspace',
    version: appVersion,
    private: true,
    description: pkg.description || 'Crew — Shared AI Coding Workspace',
    main: mainEntry,
    dependencies: prodDependencies,
  };
  fs.writeFileSync(
    path.join(appPayloadDir, 'package.json'),
    `${JSON.stringify(prodPackageJson, null, 2)}\n`,
    'utf8',
  );

  fs.cpSync(path.join(ROOT_DIR, 'dist'), path.join(appPayloadDir, 'dist'), {
    recursive: true,
    dereference: false,
  });

  const publicSrcDir = path.join(ROOT_DIR, 'public');
  if (fs.existsSync(publicSrcDir)) {
    fs.cpSync(publicSrcDir, path.join(appPayloadDir, 'public'), {
      recursive: true,
      dereference: false,
    });
  }

  const destNodeModulesDir = path.join(appPayloadDir, 'node_modules');
  fs.mkdirSync(destNodeModulesDir, { recursive: true });
  const copiedDeps = new Set();
  copyRuntimePackage('ws', srcNodeModulesDir, destNodeModulesDir, copiedDeps);

  // 5. Rename main executable, helper apps, and update Info.plist metadata
  console.log('[package:mac] Rebranding executable, helper bundles, and Info.plist...');
  const electronExecPath = path.join(macosDir, 'Electron');
  const crewExecPath = path.join(macosDir, APP_NAME);
  if (!fs.existsSync(electronExecPath)) {
    fail(`Expected Electron executable not found at ${electronExecPath}.`);
  }
  fs.renameSync(electronExecPath, crewExecPath);

  plutilSetString(infoPlistPath, 'CFBundleName', APP_NAME);
  plutilSetString(infoPlistPath, 'CFBundleDisplayName', APP_NAME);
  plutilSetString(infoPlistPath, 'CFBundleExecutable', APP_NAME);
  plutilSetString(infoPlistPath, 'CFBundleIdentifier', BUNDLE_ID);
  plutilSetString(infoPlistPath, 'CFBundleIconFile', ICON_FILE);
  plutilSetString(infoPlistPath, 'CFBundleShortVersionString', appVersion);
  plutilSetString(infoPlistPath, 'CFBundleVersion', appVersion);
  plutilRemoveIfPresent(infoPlistPath, 'ElectronAsarIntegrity');
  run('plutil', ['-lint', infoPlistPath]);

  const helperCount = rebrandHelperBundles(frameworksDir);

  // 6. Strip extended attributes, ad-hoc sign, and strictly verify signature
  console.log('[package:mac] Clearing extended attributes and ad-hoc signing bundle...');
  run('xattr', ['-cr', appBundlePath]);
  run('codesign', ['--force', '--deep', '--sign', '-', appBundlePath]);
  run('codesign', ['--verify', '--deep', '--strict', appBundlePath]);

  // 7. Report crisp summary
  const bundleBytes = getDirectorySizeBytes(appBundlePath);
  const bundleMb = (bundleBytes / (1024 * 1024)).toFixed(1);
  const icnsKb = (icnsBytes / 1024).toFixed(1);

  console.log('');
  console.log('Crew.app packaged successfully');
  console.log(`  Bundle:      ${path.relative(ROOT_DIR, appBundlePath)}`);
  console.log(`  Version:     ${appVersion} (${BUNDLE_ID})`);
  console.log(`  Entrypoint:  ${mainEntry}`);
  console.log(`  Icon:        ${ICON_FILE} (${icnsKb} KB, 10-size iconset)`);
  console.log(`  Helpers:     ${helperCount} helper bundle${helperCount === 1 ? '' : 's'} rebranded`);
  console.log(`  Runtime pkg: ${Array.from(copiedDeps).join(', ')}`);
  console.log('  Signature:   ad-hoc signed & verified (--deep --strict)');
  console.log(`  Size:        ${bundleMb} MB`);
  console.log('');
  console.log(`Launch: open ${path.relative(ROOT_DIR, appBundlePath)}`);
}

main();
