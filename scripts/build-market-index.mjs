import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

function parseSemver(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) throw new Error(`Invalid SemVer: ${a} / ${b}`);
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i];
  }
  if (!left.prerelease.length || !right.prerelease.length) {
    return left.prerelease.length ? -1 : right.prerelease.length ? 1 : 0;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    const x = left.prerelease[i];
    const y = right.prerelease[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const xNumber = /^\d+$/.test(x);
    const yNumber = /^\d+$/.test(y);
    if (xNumber && yNumber) return Number(x) - Number(y);
    if (xNumber !== yNumber) return xNumber ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const repositoryUrl = pkg.repository?.url?.replace(/\.git$/, '');
if (!repositoryUrl) throw new Error('package.json repository.url is required');

const versions = new Map();
const tags = git('tag', '--list', 'v*').split(/\r?\n/).filter(Boolean);
for (const tag of tags) {
  let commit;
  let taggedPackage;
  try {
    commit = git('rev-parse', `${tag}^{commit}`);
    taggedPackage = JSON.parse(git('show', `${commit}:package.json`));
  } catch {
    continue;
  }
  if (tag !== `v${taggedPackage.version}` || !parseSemver(taggedPackage.version)) continue;
  if (versions.has(taggedPackage.version)) continue;
  const version = {
    version: taggedPackage.version,
    publishTimestamp: Number(git('log', '-1', '--format=%ct', commit)),
    source: {
      type: 'git',
      url: repositoryUrl,
      commit,
    },
  };
  if (taggedPackage.engines?.dsh) version.engines = { dsh: taggedPackage.engines.dsh };
  versions.set(version.version, version);
}

if (!versions.size) throw new Error('No v<package.version> Git tags found');

const icon = readFileSync(path.join(root, 'icon.svg')).toString('base64');
const index = {
  format: 1,
  title: {
    zh: '会议翻译',
    en: 'Meeting Translation',
  },
  description: {
    zh: 'DeepSeek Harness 的会议实时识别与翻译插件。',
    en: 'Live meeting captions and translation for DeepSeek Harness.',
  },
  plugins: [
    {
      name: pkg.name,
      title: {
        zh: '会议翻译',
        en: 'Meeting Translation',
      },
      description: {
        zh: '捕获麦克风或系统声音，实时识别并翻译会议内容。',
        en: 'Capture microphone or system audio, transcribe meetings live, and translate each sentence.',
      },
      icon: `data:image/svg+xml;base64,${icon}`,
      author: 'chao2hang',
      homepage: `${repositoryUrl}#readme`,
      repository: {
        url: repositoryUrl,
      },
      versions: [...versions.values()].sort((a, b) => compareSemver(b.version, a.version)),
    },
  ],
};

writeFileSync(path.join(root, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
console.log(`Wrote index.json with ${versions.size} version(s): ${[...versions.keys()].join(', ')}`);
