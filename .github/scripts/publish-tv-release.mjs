import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants as fsConstants, createReadStream, createWriteStream } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TextDecoder } from 'node:util';
import { pipeline } from 'node:stream/promises';

// Public release automation, requiring no packages. No remote delete, overwrite,
// latest-release operation, or private source access is implemented.
// Local validation: node .github/scripts/publish-tv-release.mjs validate
//   --before <full-before-SHA> --after <full-public-main-push-SHA>

export const PUBLIC_REPOSITORY = 'JushiZen/Nimbus.Player';
export const ANDROID_PACKAGE = 'com.example.nimbusplayertv';
export const OFFICIAL_SIGNER_SHA256 = 'f9dc60b33f47c05ea0d1d1cea0257fa61de9ff977e32df0a3a03df549a4d158b';
export const RELEASE_CHANNEL = 'stable';
export const ANDROID_BUILD_TOOLS_VERSION = '36.1.0';
export const MAX_NOTES_UTF16_UNITS = 4096;

const SELECTED_PATHSPEC = ':(top,literal)TV-APK';
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const PRIVATE_STAGE_PREFIX = '.nimbus-tv-release-';

function fail(message) {
  throw new Error(message);
}

function isCommitSha(value) {
  return typeof value === 'string' && SHA_PATTERN.test(value) && !/^0+$/.test(value);
}

export function parseCliArgs(args) {
  if (!Array.isArray(args) || args.length < 1) fail('Usage: <validate|publish> --before <SHA> --after <SHA>.');
  const [mode, ...options] = args;
  if (mode !== 'validate' && mode !== 'publish') fail('Mode must be validate or publish.');
  const values = new Map();
  for (let index = 0; index < options.length; index += 2) {
    const flag = options[index];
    const value = options[index + 1];
    if ((flag !== '--before' && flag !== '--after') || value === undefined || values.has(flag)) {
      fail('Only one --before and one --after full SHA may be provided.');
    }
    values.set(flag, value);
  }
  const before = values.get('--before');
  const after = values.get('--after');
  if (!isCommitSha(before) || !isCommitSha(after)) {
    fail('Both --before and --after must be nonzero full commit SHAs.');
  }
  return { mode, before, after };
}

function isValidCalendarDate(value) {
  const match = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(value);
  if (!match) return false;
  const [, yearText, monthText, dayText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day;
}

function parseCandidatePath(filePath) {
  if (typeof filePath !== 'string' || filePath.includes('\\') || /[\u0000-\u001f\u007f]/u.test(filePath)) {
    return null;
  }
  const match = /^TV-APK\/Nimbus\.Player\.TV-(\d{4}\.\d{2}\.\d{2})-v([1-9]\d*)\.(apk|md)$/.exec(filePath);
  if (!match || !isValidCalendarDate(match[1])) return null;
  const versionCode = Number(match[2]);
  if (!Number.isSafeInteger(versionCode) || versionCode > 2100000000) return null;
  return { date: match[1], versionCode, extension: match[3] };
}

export function pairAddedFiles(entries) {
  if (!Array.isArray(entries)) fail('Diff entries are invalid.');
  if (entries.length === 0) return null;
  if (entries.some((entry) => !entry || entry.status !== 'A')) {
    fail('Selected TV-APK files must be newly added; edits and deletions are rejected.');
  }
  if (entries.length !== 2) {
    fail('Selected TV-APK changes must contain exactly one APK and one matching notes file.');
  }

  const parsed = entries.map((entry) => ({
    path: entry.path,
    candidate: parseCandidatePath(entry.path),
  }));
  if (parsed.some((entry) => !entry.candidate)) {
    fail('A selected TV-APK file has an unexpected name or path.');
  }

  const apk = parsed.find((entry) => entry.candidate.extension === 'apk');
  const notes = parsed.find((entry) => entry.candidate.extension === 'md');
  if (!apk || !notes ||
      apk.candidate.date !== notes.candidate.date ||
      apk.candidate.versionCode !== notes.candidate.versionCode) {
    fail('Selected TV-APK additions do not form one matching APK and notes pair.');
  }

  return {
    apkPath: apk.path,
    notesPath: notes.path,
    date: apk.candidate.date,
    versionCode: apk.candidate.versionCode,
  };
}

function containsUpdateFence(notes) {
  let activeFence = null;
  for (const line of notes.split(/\r?\n/)) {
    const opening = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!opening) continue;
    const [, fence, tail] = opening;
    if (activeFence === null) {
      if (/nimbus-update\b/i.test(tail)) return true;
      activeFence = { marker: fence[0], length: fence.length };
      continue;
    }
    if (fence[0] === activeFence.marker && fence.length >= activeFence.length && /^\s*$/.test(tail)) {
      activeFence = null;
    }
  }
  return activeFence !== null;
}

const DISCLOSURE_PATTERNS = [
  /-----BEGIN\s+(?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED)\s+)?PRIVATE KEY-----/i,
  /\bgithub_pat_[a-z0-9_]{20,}\b/i,
  /\bgh[pousr]_[a-z0-9_]{20,}\b/i,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[a-z0-9-]{16,}\b/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}\b/i,
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|client[_-]?secret|private[_-]?key|access[_-]?(?:key|token)|refresh[_-]?token|store[_-]?password|key[_-]?password|keystore[_-]?password|authorization|credential)\b\s*["']?\s*[:=]\s*["']?[^\s"'`]+/i,
  /https?:\/\/[^\s/:@]+:[^\s/@]+@/i,
  /https?:\/\/\S*[?&](?:x-amz-[a-z-]+|x-goog-[a-z-]+|sig(?:nature)?|access_token|token|api_key|credential|expires)=/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/,
  /\bnpm_[A-Za-z0-9]{20,}\b/,
  /https:\/\/hooks\.slack\.com\/services\//i,
];

export function validateReleaseNotes(notes) {
  if (typeof notes !== 'string' || notes.trim().length === 0) {
    fail('Release notes must not be empty.');
  }
  if (notes.length > MAX_NOTES_UTF16_UNITS) {
    fail(`Release notes exceed ${MAX_NOTES_UTF16_UNITS} UTF-16 characters.`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/u.test(notes)) {
    fail('Release notes contain unsafe control characters.');
  }
  if (/nimbus-update/i.test(notes.normalize('NFKC')) || containsUpdateFence(notes)) {
    fail('Release notes contain a reserved or unclosed nimbus-update Markdown fence.');
  }
  if (DISCLOSURE_PATTERNS.some((pattern) => pattern.test(notes))) {
    fail('Release notes match a credential or sensitive URL pattern.');
  }
  return notes;
}

export function buildReleasePlan({
  apkPath,
  date,
  versionCode,
  versionName,
  sizeBytes,
  sha256,
  notes,
}) {
  const candidate = parseCandidatePath(apkPath);
  if (!candidate || candidate.extension !== 'apk' ||
      candidate.date !== date || candidate.versionCode !== versionCode) {
    fail('APK filename and release date/version metadata do not agree.');
  }
  if (versionName !== date) {
    fail('APK versionName must match the date in its filename.');
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    fail('APK size is invalid.');
  }
  if (typeof sha256 !== 'string' || sha256.length !== 64 || !/^[a-f0-9]{64}$/i.test(sha256)) {
    fail('APK SHA-256 digest is invalid.');
  }
  validateReleaseNotes(notes);

  const digest = sha256.toLowerCase();
  const tag = `nimbus-tv-stable-v${versionCode}`;
  const assetName = `Nimbus-Player-TV-v${versionCode}.apk`;
  const downloadUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/download/${tag}/${assetName}`;
  const metadata = {
    schemaVersion: 1,
    channel: RELEASE_CHANNEL,
    packageName: ANDROID_PACKAGE,
    versionCode,
    versionName,
    sizeBytes,
    sha256: digest,
    downloadUrl,
  };
  const releaseName = 'Nimbus Player TV v' + versionName;
  const body = notes;

  return { tag, assetName, downloadUrl, metadata, body, releaseName };
}

function decodeText(value, label) {
  try {
    if (Buffer.isBuffer(value)) return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
    if (typeof value === 'string') return value;
  } catch {
    fail(`${label} is not valid UTF-8.`);
  }
  fail(`${label} is invalid.`);
}

export function parseNameStatus(output) {
  const text = decodeText(output, 'Git diff output');
  if (text.length === 0) return [];
  const parts = text.split('\0');
  if (parts.at(-1) !== '') fail('Git diff output must end with a NUL delimiter.');
  parts.pop();
  if (parts.length % 2 !== 0) fail('Git diff output has an incomplete status/path record.');

  const entries = [];
  for (let index = 0; index < parts.length; index += 2) {
    const status = parts[index];
    const filePath = parts[index + 1];
    if (!/^[ADMTUXB]$/.test(status) || !filePath || filePath.includes('\0')) {
      fail('Git diff output contains an unsupported status or path.');
    }
    entries.push({ status, path: filePath });
  }
  return entries;
}

function parseSignerOutput(output) {
  const text = decodeText(output, 'APK signer output');
  const schemeMatches = [...text.matchAll(/^Verified using (v[12]) scheme \([^\r\n]+\):[ \t]*(true|false)[ \t]*\r?$/gim)];
  for (const scheme of ['v1', 'v2']) {
    const matches = schemeMatches.filter((match) => match[1].toLowerCase() === scheme);
    if (matches.length !== 1 || matches[0][2].toLowerCase() !== 'true') {
      fail('APK must verify with both v1 and v2 signature schemes.');
    }
  }
  const countMatches = [...text.matchAll(/^Number of signers:\s*(\d+)\s*$/gim)];
  const signerMatches = [...text.matchAll(/^Signer #(\d+) certificate SHA-256 digest:\s*([a-f0-9:]+)\s*$/gim)];
  if (countMatches.length !== 1 || Number(countMatches[0][1]) !== 1 || signerMatches.length !== 1 ||
      Number(signerMatches[0][1]) !== 1 || signerMatches[0][2].replaceAll(':', '').toLowerCase() !== OFFICIAL_SIGNER_SHA256) {
    fail('APK must have exactly one signer with the official SHA-256 certificate.');
  }
}

function parseBadging(output, pair) {
  const text = decodeText(output, 'APK package output');
  const packageLines = [...text.matchAll(/^package:\s+name='([^']+)'\s+versionCode='(\d+)'\s+versionName='([^']*)'.*$/gim)];
  if (packageLines.length !== 1) fail('APK package metadata is missing or ambiguous.');
  const [, packageName, codeText, versionName] = packageLines[0];
  const versionCode = Number(codeText);
  if (packageName !== ANDROID_PACKAGE || !Number.isSafeInteger(versionCode) ||
      versionCode !== pair.versionCode || versionName !== pair.date) {
    fail('APK package/version metadata does not match the selected filename.');
  }
  if (/^application-(?:debuggable|test-?only)\b/im.test(text) || /\btestOnly='true'/i.test(packageLines[0][0])) {
    fail('Debug or test-only APKs cannot be published.');
  }
  return { packageName, versionCode, versionName };
}

function parseManifestSafety(output) {
  const text = decodeText(output, 'APK manifest output');
  const tags = [...text.matchAll(/^\s*E:\s+(manifest|application)(?:\s|$)/gim)].map((match) => match[1].toLowerCase());
  if (tags.filter((tag) => tag === 'manifest').length !== 1 ||
      tags.filter((tag) => tag === 'application').length !== 1) {
    fail('APK manifest is missing or ambiguous.');
  }

  for (const match of text.matchAll(/^.*A:\s+android:(debuggable|testOnly)\b[^\r\n]*?=([^\r\n]*)$/gim)) {
    const value = match[2].trim();
    const isFalse = /^(?:\(type\s+0x12\)\s*)?(?:0x0+|false)$/i.test(value);
    if (!isFalse) fail('Debug or test-only APKs cannot be published.');
  }
}

export function parseApkInspection({ signerOutput, badgingOutput, xmlOutput }, pair) {
  if (!pair || !pair.date || !Number.isSafeInteger(pair.versionCode)) {
    fail('Selected APK filename metadata is invalid.');
  }
  parseSignerOutput(signerOutput);
  const metadata = parseBadging(badgingOutput, pair);
  parseManifestSafety(xmlOutput);
  return metadata;
}

export function assertPushContext(env, before, after) {
  if (!env || env.GITHUB_ACTIONS !== 'true' || env.GITHUB_SERVER_URL !== 'https://github.com' ||
      env.GITHUB_EVENT_NAME !== 'push' || env.GITHUB_REPOSITORY !== PUBLIC_REPOSITORY ||
      env.GITHUB_REF !== 'refs/heads/main' || env.GITHUB_SHA !== after ||
      env.GITHUB_ACTOR !== env.NIMBUS_SENDER_LOGIN ||
      env.GITHUB_TRIGGERING_ACTOR !== env.NIMBUS_SENDER_LOGIN || env.GITHUB_RUN_ATTEMPT !== '1' ||
      env.NIMBUS_REPOSITORY_FULL_NAME !== PUBLIC_REPOSITORY ||
      env.NIMBUS_REPOSITORY_PRIVATE !== 'false' || env.NIMBUS_REPOSITORY_VISIBILITY !== 'public' ||
      env.NIMBUS_SENDER_TYPE !== 'User' || env.NIMBUS_PUSH_CREATED !== 'false' ||
      env.NIMBUS_PUSH_DELETED !== 'false' || env.NIMBUS_PUSH_FORCED !== 'false' ||
      env.NIMBUS_PUSH_HAS_INSTALLATION !== 'false' ||
      typeof env.GITHUB_ACTOR !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(env.GITHUB_ACTOR)) {
    fail('Publishing requires a first-attempt user push to public main in the exact repository.');
  }
  if (!isCommitSha(before) || !isCommitSha(after)) {
    fail('Push commit identifiers are invalid.');
  }
}

function assertReleaseFields(release, plan, expectedDraft, targetCommit) {
  if (!release || !Number.isSafeInteger(release.id) || release.id <= 0 ||
      release.tag_name !== plan.tag || release.name !== plan.releaseName ||
      release.body !== plan.body || release.draft !== expectedDraft ||
      release.prerelease !== false || release.target_commitish !== targetCommit) {
    fail('GitHub release metadata does not match the validated candidate.');
  }
}

function draftTemporaryDownloadUrl(release, plan) {
  const htmlUrlPrefix = `https://github.com/${PUBLIC_REPOSITORY}/releases/tag/`;
  if (typeof release?.html_url !== 'string' || !release.html_url.startsWith(htmlUrlPrefix)) return null;
  const temporaryTag = release.html_url.slice(htmlUrlPrefix.length);
  if (!/^untagged-[0-9a-f]{20}$/.test(temporaryTag)) return null;
  return `https://github.com/${PUBLIC_REPOSITORY}/releases/download/${temporaryTag}/${plan.assetName}`;
}

function assertOneApkAsset(asset, plan, allowedDownloadUrls = [plan.downloadUrl]) {
  if (!asset || !Number.isSafeInteger(asset.id) || asset.id <= 0 ||
      asset.url !== `https://api.github.com/repos/${PUBLIC_REPOSITORY}/releases/assets/${asset.id}` ||
      asset.label !== null && asset.label !== '' ||
      asset.name !== plan.assetName || asset.size !== plan.metadata.sizeBytes ||
      asset.digest !== `sha256:${plan.metadata.sha256}` || asset.state !== 'uploaded' ||
      !allowedDownloadUrls.includes(asset.browser_download_url) ||
      asset.content_type !== 'application/vnd.android.package-archive') {
    fail('GitHub release APK asset does not match the locally validated file.');
  }
}

export function assertDraft(release, assets, plan, targetCommit) {
  assertReleaseFields(release, plan, true, targetCommit);
  if (!Array.isArray(assets) || assets.length !== 1 ||
      !Array.isArray(release.assets) || release.assets.length !== 1) {
    fail('Draft release must contain exactly one APK asset.');
  }
  const allowedDownloadUrls = [plan.downloadUrl];
  const temporaryDownloadUrl = draftTemporaryDownloadUrl(release, plan);
  if (temporaryDownloadUrl) allowedDownloadUrls.push(temporaryDownloadUrl);
  assertOneApkAsset(assets[0], plan, allowedDownloadUrls);
  assertOneApkAsset(release.assets[0], plan, allowedDownloadUrls);
  if (assets[0].id !== release.assets[0].id) fail('Draft release asset identity changed.');
}

function assertPublishedRelease(release, assets, plan, targetCommit) {
  assertReleaseFields(release, plan, false, targetCommit);
  if (!Array.isArray(assets) || assets.length !== 1 ||
      !Array.isArray(release.assets) || release.assets.length !== 1) {
    fail('Published release must contain exactly one APK asset.');
  }
  assertOneApkAsset(assets[0], plan);
  assertOneApkAsset(release.assets[0], plan);
}

function commandEnvironment(source, github = false) {
  const env = { ...source };
  for (const key of ['GH_DEBUG', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GITHUB_TOKEN', 'GH_FORCE_TTY']) {
    delete env[key];
  }
  if (!github) delete env.GH_TOKEN;
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_NO_REPLACE_OBJECTS = '1';
  if (github) {
    env.GH_HOST = 'github.com';
    env.GH_REPO = PUBLIC_REPOSITORY;
    env.GH_PROMPT_DISABLED = '1';
    env.NO_COLOR = '1';
  }
  return env;
}

async function runProcess(file, args, { cwd, env = process.env, input } = {}) {
  return new Promise((resolveResult, rejectResult) => {
    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env: commandEnvironment(env, file === 'gh'),
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch {
      rejectResult(new Error('A required local command could not be started.'));
      return;
    }

    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let overflow = false;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 120000);
    timer.unref();
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > 16 * 1024 * 1024) {
          overflow = true;
          child.kill();
        } else if (stream === child.stdout) {
          stdout.push(chunk);
        } else {
          stderr.push(chunk);
        }
      });
    }
    child.on('error', () => {
      clearTimeout(timer);
      rejectResult(new Error('A required local command could not be started.'));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        rejectResult(new Error('A required local command timed out.'));
      } else if (overflow) {
        rejectResult(new Error('A local validation command returned too much output.'));
      } else {
        resolveResult({
          code: typeof code === 'number' ? code : 1,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
        });
      }
    });
    child.stdin.on('error', () => {}); // EPIPE is reported through the exit status.
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  });
}

async function checkedCommand(run, file, args, options = {}) {
  let result;
  try {
    result = await run(file, args, options);
  } catch {
    fail('A required local validation command failed.');
  }
  if (!result || result.code !== 0) fail('A required local validation command failed.');
  return result.stdout;
}

async function sha256File(filePath) {
  const digest = createHash('sha256');
  await new Promise((resolveHash, rejectHash) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => digest.update(chunk));
    stream.on('error', () => rejectHash(new Error('The APK could not be read for hashing.')));
    stream.on('end', resolveHash);
  });
  return digest.digest('hex');
}

async function assertRootedRegularFile(root, relativePath) {
  if (typeof relativePath !== 'string' || relativePath.includes('\\') || relativePath.includes('\0')) {
    fail('Selected file path is invalid.');
  }
  const rootPath = resolve(root);
  const rootInfo = await lstat(rootPath).catch(() => null);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) fail('Workspace root must be a real directory.');

  const absolutePath = resolve(rootPath, ...relativePath.split('/'));
  const relativeCheck = path.relative(rootPath, absolutePath);
  if (!relativeCheck || relativeCheck === '..' || relativeCheck.startsWith(`..${sep}`) || path.isAbsolute(relativeCheck)) {
    fail('Selected file must be rooted inside the workspace.');
  }

  let current = rootPath;
  const segments = relativePath.split('/');
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]);
    const info = await lstat(current).catch(() => null);
    if (!info) fail('A selected TV-APK file is missing.');
    if (info.isSymbolicLink()) fail('Selected TV-APK files and directories cannot be symlinks.');
    if (index < segments.length - 1 && !info.isDirectory()) {
      fail('Selected TV-APK parent path is not a directory.');
    }
    if (index === segments.length - 1 && !info.isFile()) {
      fail('Selected TV-APK assets must be regular files.');
    }
  }
  return absolutePath;
}

async function readReleaseNotes(filePath) {
  let buffer;
  try {
    const handle = await open(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 4 * MAX_NOTES_UTF16_UNITS) fail('Release notes exceed the local byte limit.');
      buffer = await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch {
    fail('Release notes file could not be read.');
  }
  let notes;
  try {
    notes = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
  } catch {
    fail('Release notes must be valid UTF-8.');
  }
  return validateReleaseNotes(notes);
}

async function createPrivateStage(root, sourceApk, versionCode) {
  let stageDirectory;
  try {
    stageDirectory = await mkdtemp(join(root, PRIVATE_STAGE_PREFIX));
    await chmod(stageDirectory, 0o700);
    const stagedApk = join(stageDirectory, `nimbus-tv-stable-v${versionCode}.apk`);
    const sourceHandle = await open(sourceApk, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      const sourceInfo = await sourceHandle.stat();
      if (!sourceInfo.isFile()) fail('Staged APK source is not a regular file.');
      await pipeline(
        sourceHandle.createReadStream({ autoClose: false }),
        createWriteStream(stagedApk, { flags: 'wx', mode: 0o600 }),
      );
    } finally {
      await sourceHandle.close();
    }
    const info = await lstat(stagedApk);
    if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || !Number.isSafeInteger(info.size)) {
      fail('Staged APK is not a regular non-empty file.');
    }
    return { directory: stageDirectory, apkPath: stagedApk, sizeBytes: info.size };
  } catch (error) {
    if (stageDirectory) await rm(stageDirectory, { recursive: true, force: true }).catch(() => {});
    if (error instanceof Error && error.message.startsWith('Staged APK')) throw error;
    fail('Private local APK staging failed.');
  }
}

export async function inspectApk(stagePath, pair, { run, tools, root }) {
  const signerOutput = await checkedCommand(run, tools.apksigner, [
    'verify', '--verbose', '--print-certs', stagePath,
  ], { cwd: root });
  const badgingOutput = await checkedCommand(run, tools.aapt, ['dump', 'badging', stagePath], { cwd: root });
  const xmlOutput = await checkedCommand(
    run,
    tools.aapt,
    ['dump', 'xmltree', stagePath, 'AndroidManifest.xml'],
    { cwd: root },
  );
  return parseApkInspection({ signerOutput, badgingOutput, xmlOutput }, pair);
}

export async function findAndroidBuildToolsTool(name, {
  env = process.env,
  platform = process.platform,
} = {}) {
  if (name !== 'apksigner' && name !== 'aapt') fail('Unsupported Android SDK Build Tools utility.');
  const executable = platform === 'win32' ? `${name}.exe` : name;
  const sdkRoots = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT, '/usr/local/lib/android/sdk']
    .filter((value, index, values) => value && values.indexOf(value) === index);
  for (const sdkRoot of sdkRoots) {
    const candidate = join(sdkRoot, 'build-tools', ANDROID_BUILD_TOOLS_VERSION, executable);
    try {
      await access(candidate, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
      return candidate;
    } catch {
      // Continue through the configured SDK roots, always using the pinned version.
    }
  }
  fail(`Android SDK Build Tools ${ANDROID_BUILD_TOOLS_VERSION} ${name} is unavailable; install Build Tools ${ANDROID_BUILD_TOOLS_VERSION} or set ANDROID_HOME/ANDROID_SDK_ROOT to an SDK containing it.`);
}

function parseIncludedApiResponse(result) {
  const text = decodeText(result.stdout, 'GitHub API response');
  const separatorIndex = text.indexOf('\r\n\r\n');
  if (separatorIndex < 0) fail('GitHub API returned an invalid response.');
  const headerText = text.slice(0, separatorIndex);
  const statusLine = headerText.split(/\r?\n/, 1)[0];
  const statusMatch = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i.exec(statusLine);
  if (!statusMatch) fail('GitHub API returned an invalid status.');
  const status = Number(statusMatch[1]);
  const bodyText = text.slice(separatorIndex + 4).trim();
  let body = null;
  if (bodyText) {
    try {
      body = JSON.parse(bodyText);
    } catch {
      fail('GitHub API returned invalid JSON.');
    }
  }
  return { status, body };
}

async function githubApi(run, { cwd, method, endpoint, headers = [], payload, inputFile }) {
  const args = ['api', '--hostname', 'github.com', '--include', '--method', method,
    '--header', 'Accept: application/vnd.github+json',
    '--header', 'X-GitHub-Api-Version: 2022-11-28'];
  for (const header of headers) args.push('--header', header);
  let input;
  if (inputFile) args.push('--input', inputFile);
  else if (payload !== undefined) {
    args.push('--input', '-');
    input = JSON.stringify(payload);
  }
  args.push(endpoint);

  let result;
  try {
    result = await run('gh', args, { cwd, input });
  } catch {
    fail('GitHub API request failed.');
  }
  if (!result || !Buffer.isBuffer(result.stdout) && typeof result.stdout !== 'string') {
    fail('GitHub API returned an invalid response.');
  }
  return parseIncludedApiResponse(result);
}

async function getApiBody(run, options, { allowNotFound = false } = {}) {
  const response = await githubApi(run, { ...options, method: 'GET' });
  if (allowNotFound && response.status === 404) return null;
  if (response.status < 200 || response.status >= 300) fail('GitHub API request failed.');
  return response.body;
}

async function getReleaseAssets(run, cwd, releaseId) {
  const result = await getApiBody(run, {
    cwd,
    endpoint: `repos/${PUBLIC_REPOSITORY}/releases/${releaseId}/assets?per_page=100&page=1`,
  });
  if (!Array.isArray(result)) fail('GitHub returned an invalid release asset list.');
  return result;
}

async function assertPublicRepository(run, cwd) {
  const repository = await getApiBody(run, { cwd, endpoint: `repos/${PUBLIC_REPOSITORY}` });
  if (repository?.full_name !== PUBLIC_REPOSITORY || repository.private !== false || repository.visibility !== 'public') {
    fail('The exact target repository is not public.');
  }
}

async function assertTagAndReleaseUnused(run, cwd, tag) {
  const ref = await getApiBody(run, {
    cwd,
    endpoint: `repos/${PUBLIC_REPOSITORY}/git/ref/tags/${tag}`,
  }, { allowNotFound: true });
  if (ref !== null) fail('The candidate release tag already exists.');

  for (let page = 1; page <= 100; page += 1) {
    const releases = await getApiBody(run, {
      cwd,
      endpoint: `repos/${PUBLIC_REPOSITORY}/releases?per_page=100&page=${page}`,
    });
    if (!Array.isArray(releases)) fail('GitHub returned an invalid release list.');
    if (releases.some((release) => release?.tag_name === tag)) {
      fail('A release, including a draft, already uses the candidate tag.');
    }
    if (releases.length < 100) break;
    if (page === 100) fail('Could not prove the candidate release tag is unused.');
  }

  const release = await getApiBody(run, {
    cwd,
    endpoint: `repos/${PUBLIC_REPOSITORY}/releases/tags/${tag}`,
  }, { allowNotFound: true });
  if (release !== null) fail('A release already exists for the candidate tag.');
}

async function prepareCandidate({ root, pair, run, tools }) {
  const apkSource = await assertRootedRegularFile(root, pair.apkPath);
  const notesSource = await assertRootedRegularFile(root, pair.notesPath);
  const notes = await readReleaseNotes(notesSource);
  const staged = await createPrivateStage(root, apkSource, pair.versionCode);
  try {
    const apkSha256 = await sha256File(staged.apkPath);
    const apkMetadata = await inspectApk(staged.apkPath, pair, { run, tools, root });
    const plan = buildReleasePlan({
      ...pair,
      versionName: apkMetadata.versionName,
      sizeBytes: staged.sizeBytes,
      sha256: apkSha256,
      notes,
    });
    return { staged, plan };
  } catch (error) {
    await rm(staged.directory, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function assertCheckedOutCommit(run, root, before, after) {
  const head = decodeText(await checkedCommand(run, 'git', ['rev-parse', 'HEAD'], { cwd: root }), 'Git HEAD').trim();
  if (head !== after) fail('Checked out commit does not match the push head.');
  const ancestry = await run('git', ['merge-base', '--is-ancestor', before, after], { cwd: root });
  if (!ancestry || ancestry.code !== 0) fail('Push base is not an ancestor of the push head.');
}

async function loadSelectedPair(run, root, before, after) {
  const diff = await checkedCommand(run, 'git', [
    'diff', '--no-ext-diff', '--no-renames', '--name-status', '-z',
    before, after, '--', SELECTED_PATHSPEC,
  ], { cwd: root });
  return pairAddedFiles(parseNameStatus(diff));
}

async function publishCandidate({ run, root, env, after, staged, plan }) {
  await assertPublicRepository(run, root);
  await assertTagAndReleaseUnused(run, root, plan.tag);

  const createPayload = {
    tag_name: plan.tag,
    target_commitish: after,
    name: plan.releaseName,
    body: plan.body,
    draft: true,
    prerelease: false,
    make_latest: 'false',
    generate_release_notes: false,
  };
  const createResponse = await githubApi(run, {
    cwd: root,
    method: 'POST',
    endpoint: `repos/${PUBLIC_REPOSITORY}/releases`,
    payload: createPayload,
  });
  if (createResponse.status < 200 || createResponse.status >= 300 ||
      !createResponse.body || createResponse.body.tag_name !== plan.tag ||
      createResponse.body.draft !== true || createResponse.body.prerelease !== false ||
      createResponse.body.target_commitish !== after || !Number.isSafeInteger(createResponse.body.id) ||
      createResponse.body.id <= 0) {
    fail('GitHub did not create the expected draft release.');
  }
  const releaseId = createResponse.body.id;

  const uploadEndpoint = `https://uploads.github.com/repos/${PUBLIC_REPOSITORY}/releases/${releaseId}/assets?name=${encodeURIComponent(plan.assetName)}`;
  const uploadResponse = await githubApi(run, {
    cwd: root,
    method: 'POST',
    endpoint: uploadEndpoint,
    inputFile: staged.apkPath,
    headers: ['Content-Type: application/vnd.android.package-archive'],
  });
  if (uploadResponse.status < 200 || uploadResponse.status >= 300) {
    fail('GitHub rejected the APK upload.');
  }

  const draft = await getApiBody(run, {
    cwd: root,
    endpoint: `repos/${PUBLIC_REPOSITORY}/releases/${releaseId}`,
  });
  const draftAssets = await getReleaseAssets(run, root, releaseId);
  assertDraft(draft, draftAssets, plan, after);

  const publishResponse = await githubApi(run, {
    cwd: root,
    method: 'PATCH',
    endpoint: `repos/${PUBLIC_REPOSITORY}/releases/${releaseId}`,
    payload: { draft: false, prerelease: false, make_latest: 'false' },
  });
  if (publishResponse.status < 200 || publishResponse.status >= 300 ||
      !publishResponse.body || publishResponse.body.draft !== false ||
      publishResponse.body.prerelease !== false) {
    fail('GitHub did not publish the validated draft release.');
  }

  const published = await getApiBody(run, {
    cwd: root,
    endpoint: `repos/${PUBLIC_REPOSITORY}/releases/${releaseId}`,
  });
  const publishedAssets = await getReleaseAssets(run, root, releaseId);
  assertPublishedRelease(published, publishedAssets, plan, after);
  return { status: 'published', tag: plan.tag, assetName: plan.assetName };
}

export async function runRelease({ mode, root, before, after, run = runProcess, tools, env = process.env }) {
  if (mode !== 'validate' && mode !== 'publish') fail('Mode must be validate or publish.');
  if (mode === 'publish') assertPushContext(env, before, after);
  if (!isCommitSha(before) || !isCommitSha(after) || before === after) {
    fail('Before/after commit identifiers are invalid.');
  }

  const workspace = resolve(root);
  await assertCheckedOutCommit(run, workspace, before, after);
  const pair = await loadSelectedPair(run, workspace, before, after);
  if (!pair) return { status: 'skipped' };

  const availableTools = tools ?? {
    apksigner: await findAndroidBuildToolsTool('apksigner'),
    aapt: await findAndroidBuildToolsTool('aapt'),
  };
  const { staged, plan } = await prepareCandidate({
    root: workspace,
    pair,
    run,
    tools: availableTools,
  });
  try {
    if (mode === 'validate') return { status: 'validated', plan };
    return await publishCandidate({ run, root: workspace, env, after, staged, plan });
  } finally {
    await rm(staged.directory, { recursive: true, force: true }).catch(() => {});
  }
}

function eventValue(value) {
  if (typeof value === 'boolean') return String(value);
  if (value === undefined || value === null) return '';
  return String(value);
}

function githubPushEnvironment(processEnv, event) {
  return {
    ...processEnv,
    NIMBUS_REPOSITORY_FULL_NAME: event.repository?.full_name,
    NIMBUS_REPOSITORY_PRIVATE: event.repository?.private,
    NIMBUS_REPOSITORY_VISIBILITY: event.repository?.visibility,
    NIMBUS_SENDER_TYPE: event.sender?.type,
    NIMBUS_SENDER_LOGIN: event.sender?.login,
    NIMBUS_PUSH_CREATED: event.created,
    NIMBUS_PUSH_DELETED: event.deleted,
    NIMBUS_PUSH_FORCED: event.forced,
    NIMBUS_PUSH_HAS_HEAD_COMMIT: Boolean(event.head_commit),
    NIMBUS_PUSH_COMMIT_COUNT: Array.isArray(event.commits) ? event.commits.length : 0,
    NIMBUS_PUSH_BEFORE_SHA: event.before,
    NIMBUS_PUSH_AFTER_SHA: event.after,
  };
}

async function main() {
  const { mode, before, after } = parseCliArgs(process.argv.slice(2));

  let env = process.env;
  if (mode === 'publish') {
    let event;
    try {
      event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
    } catch {
      fail('GitHub push event could not be validated.');
    }
    env = githubPushEnvironment(process.env, event);
    if (before !== event.before || after !== event.after) {
      fail('Command line commit range does not match the GitHub push event.');
    }
    for (const key of [
      'NIMBUS_REPOSITORY_PRIVATE', 'NIMBUS_PUSH_CREATED', 'NIMBUS_PUSH_DELETED',
      'NIMBUS_PUSH_FORCED', 'NIMBUS_PUSH_HAS_HEAD_COMMIT',
    ]) env[key] = eventValue(env[key]);
    env.NIMBUS_PUSH_COMMIT_COUNT = String(env.NIMBUS_PUSH_COMMIT_COUNT);
  }

  const outcome = await runRelease({
    mode,
    root: process.cwd(),
    before,
    after,
    env,
  });
  if (outcome.status === 'skipped') {
    process.stdout.write('No selected TV APK pair; safely skipped.\n');
  } else if (outcome.status === 'validated') {
    process.stdout.write(`Validated ${outcome.plan.tag}; no release was published.\n`);
  } else {
    process.stdout.write(`Published ${outcome.tag} with APK asset ${outcome.assetName}.\n`);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    const safeMessage = error instanceof Error && /^[A-Za-z0-9 .,;:'()-]{1,180}$/.test(error.message)
      ? error.message
      : 'TV APK release candidate failed closed.';
    process.stderr.write(`${safeMessage}\n`);
    process.exitCode = 1;
  });
}
