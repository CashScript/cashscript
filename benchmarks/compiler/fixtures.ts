import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paryonArtifacts } from '@paryonusd/contracts';
import type { BenchmarkCase } from './types.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(THIS_DIR, 'fixtures');

const PRAGMA_REGEX = /^\uFEFF?[ \t]*pragma\s+cashscript\s+[^;]+;/gm;
const IMPORT_REGEX = /\bimport\s+["']([^"']+)["']\s*;/g;
const PACKAGE_PREFIX = 'package:';

interface ArtifactWithSource {
  readonly contractName: string;
  readonly source: string;
}

export function normalizePragmaDirective(source: string): string {
  return source.replace(PRAGMA_REGEX, 'pragma cashscript >=0.14.0;');
}

function stripComments(source: string): string {
  return source.replace(
    /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_, str: string | undefined) => str ?? '',
  );
}

function collectArtifacts(root: Record<string, unknown>): ArtifactWithSource[] {
  const results: ArtifactWithSource[] = [];
  const seenNames = new Set<string>();

  const visit = (node: Record<string, unknown>): void => {
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') {
        if ('source' in value && 'contractName' in value) {
          const artifact = value as ArtifactWithSource;
          if (seenNames.has(artifact.contractName)) {
            throw new Error(`Duplicate contractName "${artifact.contractName}" in @paryonusd/contracts`);
          }
          seenNames.add(artifact.contractName);
          results.push(artifact);
        } else {
          visit(value as Record<string, unknown>);
        }
      }
    }
  };

  visit(root);
  return results;
}

function getParyonBenchmarks(includeAll: boolean): BenchmarkCase[] {
  const archetype = 'DeFi (ParyonUSD v1)';

  if (includeAll) {
    return collectArtifacts(paryonArtifacts as unknown as Record<string, unknown>).map((artifact) => ({
      archetype,
      name: artifact.contractName,
      source: { kind: 'inline', source: normalizePragmaDirective(artifact.source) },
    }));
  }

  const representative: ArtifactWithSource[] = [
    paryonArtifacts.artifactBorrowing,
    paryonArtifacts.redeemer.artifactRedemption,
    paryonArtifacts.loanContractFunctions.artifactFunctionManage,
    paryonArtifacts.stabilityPool.poolContractFunctions.artifactFunctionNewPeriodPool,
  ];

  return representative.map((artifact) => ({
    archetype,
    name: artifact.contractName,
    source: { kind: 'inline', source: normalizePragmaDirective(artifact.source) },
  }));
}

export function getDefaultBenchmarks(options: { allParyon: boolean }): BenchmarkCase[] {
  return [
    ...getParyonBenchmarks(options.allParyon),
    {
      archetype: 'Loops (Cashtoo)',
      name: 'Setup',
      source: { kind: 'file', filePath: path.join(FIXTURES_DIR, 'cashtoo/Setup.cash') },
    },
    {
      archetype: 'Loops (Cashtoo)',
      name: 'Ledger',
      source: { kind: 'file', filePath: path.join(FIXTURES_DIR, 'cashtoo/Ledger.cash') },
    },
    {
      archetype: 'ZK (BN254)',
      name: 'vkx',
      source: { kind: 'file', filePath: path.join(FIXTURES_DIR, 'zk-bn254/vkx.cash') },
    },
    {
      archetype: 'ZK (BN254)',
      name: 'miller',
      source: { kind: 'file', filePath: path.join(FIXTURES_DIR, 'zk-bn254/miller.cash') },
    },
  ];
}

function hasContractDeclaration(source: string): boolean {
  return /\bcontract\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/.test(stripComments(source));
}

export function discoverDirectoryBenchmarks(dirPath: string, normalizePragma: boolean): BenchmarkCase[] {
  const resolvedRoot = path.resolve(dirPath);
  const cases: BenchmarkCase[] = [];

  const walk = (currentDir: string): void => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith('.cash')) {
        const source = fs.readFileSync(fullPath, 'utf8');
        if (!hasContractDeclaration(source)) {
          continue;
        }
        const relPath = path.relative(resolvedRoot, fullPath).split(path.sep).join('/');
        cases.push({
          archetype: path.basename(resolvedRoot),
          name: relPath.replace(/\.cash$/, ''),
          source: { kind: 'file', filePath: fullPath, normalizePragma },
        });
      }
    }
  };

  walk(resolvedRoot);
  return cases;
}

function toRealPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function isFileOnDisk(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isPackageImport(importPath: string): boolean {
  return !importPath.startsWith('./') && !importPath.startsWith('../') && !importPath.startsWith('/');
}

function resolvePackageImportOnDisk(fromDir: string, importPath: string): string | undefined {
  let currentDir = fromDir;
  while (true) {
    const candidate = path.join(currentDir, 'node_modules', importPath);
    if (isFileOnDisk(candidate)) {
      return toRealPath(candidate);
    }
    const parent = path.dirname(currentDir);
    if (parent === currentDir) {
      return undefined;
    }
    currentDir = parent;
  }
}

function resolveLogicalPath(importerLogicalPath: string | undefined, importPath: string): string {
  if (isPackageImport(importPath)) {
    return `${PACKAGE_PREFIX}${path.posix.normalize(importPath)}`;
  }
  if (importerLogicalPath === undefined) {
    return path.posix.normalize(importPath);
  }
  if (importerLogicalPath.startsWith(PACKAGE_PREFIX)) {
    const pkgDir = path.posix.dirname(importerLogicalPath.slice(PACKAGE_PREFIX.length));
    return `${PACKAGE_PREFIX}${path.posix.normalize(path.posix.join(pkgDir, importPath))}`;
  }
  return path.posix.normalize(path.posix.join(path.posix.dirname(importerLogicalPath), importPath));
}

function extractImportPaths(source: string): string[] {
  const stripped = stripComments(source);
  const paths: string[] = [];
  for (const match of stripped.matchAll(IMPORT_REGEX)) {
    paths.push(match[1]);
  }
  return paths;
}

export function loadNormalizedImportGraph(entryFilePath: string): { source: string; files: Record<string, string> } {
  const files: Record<string, string> = {};
  const visitedLogicalPaths = new Set<string>();

  const loadImports = (currentDiskPath: string, currentLogicalPath: string | undefined, source: string): void => {
    const fromDir = path.dirname(currentDiskPath);
    for (const importPath of extractImportPaths(source)) {
      const targetLogicalPath = resolveLogicalPath(currentLogicalPath, importPath);
      if (visitedLogicalPaths.has(targetLogicalPath)) {
        continue;
      }
      visitedLogicalPaths.add(targetLogicalPath);

      const targetDiskPath = isPackageImport(importPath)
        ? resolvePackageImportOnDisk(fromDir, importPath)
        : toRealPath(path.resolve(fromDir, importPath));

      if (!targetDiskPath || !isFileOnDisk(targetDiskPath)) {
        continue;
      }

      const importedSource = normalizePragmaDirective(fs.readFileSync(targetDiskPath, 'utf8'));
      files[targetLogicalPath] = importedSource;
      loadImports(targetDiskPath, targetLogicalPath, importedSource);
    }
  };

  const realEntryPath = toRealPath(entryFilePath);
  const entrySource = normalizePragmaDirective(fs.readFileSync(realEntryPath, 'utf8'));
  loadImports(realEntryPath, undefined, entrySource);
  return { source: entrySource, files };
}
