import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANDROID_BUILD_TOOLS_VERSION,
  ANDROID_PACKAGE,
  OFFICIAL_SIGNER_SHA256,
  PUBLIC_REPOSITORY,
  assertDraft,
  buildReleasePlan,
  findAndroidBuildToolsTool,
  inspectApk,
  parseApkInspection,
  runRelease,
} from './publish-tv-release.mjs';

// Synthetic command output only: no APK reads, subprocesses, credentials, or network.
const pair = { date: '2026.12.14', versionCode: 7 };
const signerOutput = [
  'Verifies',
  'Verified using v1 scheme (JAR signing): true',
  'Verified using v2 scheme (APK Signature Scheme v2): true',
  'Verified using v3 scheme (APK Signature Scheme v3): false',
  'Number of signers: 1',
  `Signer #1 certificate SHA-256 digest: ${OFFICIAL_SIGNER_SHA256}`,
].join('\n');
const inspection = {
  signerOutput,
  badgingOutput: `package: name='${ANDROID_PACKAGE}' versionCode='7' versionName='${pair.date}'`,
  xmlOutput: 'E: manifest (line=1)\n  E: application (line=2)\n',
};
const expectedMetadata = {
  packageName: ANDROID_PACKAGE,
  versionCode: pair.versionCode,
  versionName: pair.date,
};

async function createSdkTool(sdkRoot, version, name, platform = process.platform) {
  const filename = platform === 'win32' ? `${name}.exe` : name;
  const toolPath = join(sdkRoot, 'build-tools', version, filename);
  await mkdir(join(sdkRoot, 'build-tools', version), { recursive: true });
  await writeFile(toolPath, 'synthetic tool');
  if (platform !== 'win32') await chmod(toolPath, 0o755);
  return toolPath;
}

test('selects only Build Tools 36.1.0 from the preferred environment SDK root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nimbus-tv-sdk-'));
  try {
    const preferredSdk = join(root, 'preferred-sdk');
    const secondarySdk = join(root, 'secondary-sdk');
    await createSdkTool(preferredSdk, '34.0.0', 'apksigner');
    await createSdkTool(preferredSdk, '36.0.0', 'aapt');
    const expectedApksigner = await createSdkTool(preferredSdk, ANDROID_BUILD_TOOLS_VERSION, 'apksigner');
    const expectedAapt = await createSdkTool(secondarySdk, ANDROID_BUILD_TOOLS_VERSION, 'aapt');

    assert.equal(await findAndroidBuildToolsTool('apksigner', {
      env: { ANDROID_HOME: preferredSdk, ANDROID_SDK_ROOT: secondarySdk, PATH: root },
      platform: process.platform,
    }), expectedApksigner);
    assert.equal(await findAndroidBuildToolsTool('aapt', {
      env: { ANDROID_HOME: preferredSdk, ANDROID_SDK_ROOT: secondarySdk, PATH: root },
      platform: process.platform,
    }), expectedAapt);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('reports the pinned Build Tools version clearly when it is absent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nimbus-tv-sdk-missing-'));
  try {
    const sdk = join(root, 'sdk');
    const pathDirectory = join(root, 'path');
    await createSdkTool(sdk, '34.0.0', 'apksigner');
    await createSdkTool(sdk, '36.0.0', 'aapt');
    await createSdkTool(pathDirectory, ANDROID_BUILD_TOOLS_VERSION, 'aapt');

    await assert.rejects(
      findAndroidBuildToolsTool('apksigner', {
        env: { ANDROID_HOME: sdk, PATH: pathDirectory },
        platform: process.platform,
      }),
      new RegExp(`Build Tools ${ANDROID_BUILD_TOOLS_VERSION} apksigner is unavailable; install Build Tools ${ANDROID_BUILD_TOOLS_VERSION}`),
    );
    await assert.rejects(
      findAndroidBuildToolsTool('aapt', {
        env: { ANDROID_HOME: sdk, PATH: pathDirectory },
        platform: process.platform,
      }),
      new RegExp(`Build Tools ${ANDROID_BUILD_TOOLS_VERSION} aapt is unavailable; install Build Tools ${ANDROID_BUILD_TOOLS_VERSION}`),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('accepts the official single signer with both v1 and v2 verified', () => {
  assert.deepEqual(parseApkInspection(inspection, pair), expectedMetadata);
});

test('accepts ordinary warnings, including CRLF output', () => {
  assert.deepEqual(parseApkInspection({
    ...inspection,
    signerOutput: `${signerOutput}\nWARNING: synthetic ordinary signing warning\n`.replaceAll('\n', '\r\n'),
  }, pair), expectedMetadata);
});

test('rejects an incorrect certificate or multiple signers', () => {
  for (const output of [
    signerOutput.replace(OFFICIAL_SIGNER_SHA256, '0'.repeat(64)),
    signerOutput.replace('Number of signers: 1', 'Number of signers: 2'),
    `${signerOutput}\nSigner #2 certificate SHA-256 digest: ${OFFICIAL_SIGNER_SHA256}`,
  ]) {
    assert.throws(() => parseApkInspection({ ...inspection, signerOutput: output }, pair), /exactly one signer with the official/);
  }
});

test('rejects missing, false, or conflicting v1/v2 verification', () => {
  for (const scheme of ['v1', 'v2']) {
    const line = signerOutput.split('\n').find((value) => value.startsWith(`Verified using ${scheme} scheme`));
    for (const output of [
      signerOutput.replace(line, ''),
      signerOutput.replace(line, line.replace('true', 'false')),
      `${signerOutput}\n${line.replace('true', 'false')}`,
    ]) {
      assert.throws(() => parseApkInspection({ ...inspection, signerOutput: output }, pair), /both v1 and v2/);
    }
  }
});

test('keeps Android package, version, and production APK checks', () => {
  for (const badgingOutput of [
    inspection.badgingOutput.replace(ANDROID_PACKAGE, 'com.example.other'),
    inspection.badgingOutput.replace("versionCode='7'", "versionCode='8'"),
    inspection.badgingOutput.replace(pair.date, '2026.12.13'),
    `${inspection.badgingOutput}\napplication-debuggable`,
    `${inspection.badgingOutput} testOnly='true'`,
  ]) {
    assert.throws(() => parseApkInspection({ ...inspection, badgingOutput }, pair), /metadata does not match|Debug or test-only/);
  }
  for (const flag of ['debuggable', 'testOnly']) {
    assert.throws(() => parseApkInspection({
      ...inspection,
      xmlOutput: `${inspection.xmlOutput}    A: android:${flag}(0x0101000f)=(type 0x12)0xffffffff\n`,
    }, pair), /Debug or test-only/);
  }
});

test('runs verification without --Werr and rejects any nonzero exit status', async () => {
  for (const code of [0, 1]) {
    const calls = [];
    const run = async (file, args) => {
      calls.push([file, args]);
      if (file === 'apksigner') {
        assert.deepEqual(args, ['verify', '--verbose', '--print-certs', 'synthetic.apk']);
        return { code, stdout: signerOutput, stderr: 'WARNING: synthetic ordinary signing warning' };
      }
      assert.equal(file, 'aapt');
      if (args[1] === 'badging') return { code: 0, stdout: inspection.badgingOutput };
      assert.deepEqual(args, ['dump', 'xmltree', 'synthetic.apk', 'AndroidManifest.xml']);
      return { code: 0, stdout: inspection.xmlOutput };
    };
    const result = inspectApk('synthetic.apk', pair, {
      run,
      tools: { apksigner: 'apksigner', aapt: 'aapt' },
      root: '.',
    });
    if (code === 0) {
      assert.deepEqual(await result, expectedMetadata);
      assert.equal(calls.length, 3);
    } else {
      await assert.rejects(result, /required local validation command failed/);
      assert.equal(calls.length, 1);
    }
  }
});

test('uses the established APK asset name and notification URL while keeping the technical tag', () => {
  const plan = buildReleasePlan({
    apkPath: `TV-APK/Nimbus.Player.TV-${pair.date}-v${pair.versionCode}.apk`,
    ...pair,
    versionName: pair.date,
    sizeBytes: 123,
    sha256: 'a'.repeat(64),
    notes: 'Synthetic release notes.',
  });
  assert.equal(plan.tag, 'nimbus-tv-stable-v7');
  assert.equal(plan.assetName, 'Nimbus-Player-TV-v7.apk');
  assert.equal(plan.downloadUrl, 'https://github.com/JushiZen/Nimbus.Player/releases/download/nimbus-tv-stable-v7/Nimbus-Player-TV-v7.apk');
  assert.equal(plan.metadata.downloadUrl, plan.downloadUrl);
  assert.equal(plan.metadata.channel, 'stable');
});

function makeReleasePlan() {
  return buildReleasePlan({
    apkPath: `TV-APK/Nimbus.Player.TV-${pair.date}-v${pair.versionCode}.apk`,
    ...pair,
    versionName: pair.date,
    sizeBytes: 123,
    sha256: 'a'.repeat(64),
    notes: 'Synthetic release notes.',
  });
}

function makeReleaseAsset(plan, browserDownloadUrl = plan.downloadUrl, digest = plan.metadata.sha256) {
  return {
    id: 73,
    url: `https://api.github.com/repos/${PUBLIC_REPOSITORY}/releases/assets/73`,
    label: null,
    name: plan.assetName,
    size: plan.metadata.sizeBytes,
    digest: `sha256:${digest}`,
    state: 'uploaded',
    browser_download_url: browserDownloadUrl,
    content_type: 'application/vnd.android.package-archive',
  };
}

function makeDraftRelease(plan, htmlUrl, asset) {
  return {
    id: 42,
    tag_name: plan.tag,
    name: plan.releaseName,
    body: plan.body,
    draft: true,
    prerelease: false,
    target_commitish: 'b'.repeat(40),
    html_url: htmlUrl,
    assets: [asset],
  };
}

test('accepts the authentic temporary URL when draft metadata and APK asset match', () => {
  const plan = makeReleasePlan();
  const temporaryTag = 'untagged-190cc70001ec675db849';
  const htmlUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/tag/${temporaryTag}`;
  const assetUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/download/${temporaryTag}/${plan.assetName}`;
  const asset = makeReleaseAsset(plan, assetUrl);

  assert.doesNotThrow(() => assertDraft(
    makeDraftRelease(plan, htmlUrl, asset),
    [asset],
    plan,
    'b'.repeat(40),
  ));
});

test('continues to accept the exact final URL on a draft asset', () => {
  const plan = makeReleasePlan();
  const asset = makeReleaseAsset(plan);

  assert.doesNotThrow(() => assertDraft(
    makeDraftRelease(plan, undefined, asset),
    [asset],
    plan,
    'b'.repeat(40),
  ));
});

test('rejects temporary draft URLs with an untrusted release host or repository', () => {
  const plan = makeReleasePlan();
  const temporaryTag = 'untagged-190cc70001ec675db849';
  const invalidPairs = [
    [
      `https://github.com.evil/${PUBLIC_REPOSITORY}/releases/tag/${temporaryTag}`,
      `https://github.com.evil/${PUBLIC_REPOSITORY}/releases/download/${temporaryTag}/${plan.assetName}`,
    ],
    [
      `https://github.com/JushiZen/Other/releases/tag/${temporaryTag}`,
      `https://github.com/JushiZen/Other/releases/download/${temporaryTag}/${plan.assetName}`,
    ],
  ];

  for (const [htmlUrl, assetUrl] of invalidPairs) {
    const asset = makeReleaseAsset(plan, assetUrl);
    assert.throws(() => assertDraft(
      makeDraftRelease(plan, htmlUrl, asset),
      [asset],
      plan,
      'b'.repeat(40),
    ), /APK asset does not match/);
  }
});

test('rejects a temporary asset URL whose release ID differs from the draft URL', () => {
  const plan = makeReleasePlan();
  const htmlUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/tag/untagged-190cc70001ec675db849`;
  const assetUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/download/untagged-190cc70001ec675db840/${plan.assetName}`;
  const asset = makeReleaseAsset(plan, assetUrl);

  assert.throws(() => assertDraft(
    makeDraftRelease(plan, htmlUrl, asset),
    [asset],
    plan,
    'b'.repeat(40),
  ), /APK asset does not match/);
});

test('rejects a temporary draft asset with the wrong digest', () => {
  const plan = makeReleasePlan();
  const temporaryTag = 'untagged-190cc70001ec675db849';
  const htmlUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/tag/${temporaryTag}`;
  const assetUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/download/${temporaryTag}/${plan.assetName}`;
  const asset = makeReleaseAsset(plan, assetUrl, 'f'.repeat(64));

  assert.throws(() => assertDraft(
    makeDraftRelease(plan, htmlUrl, asset),
    [asset],
    plan,
    'b'.repeat(40),
  ), /APK asset does not match/);
});

test('published validation rejects a temporary asset URL after accepting the draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nimbus-tv-publish-url-'));
  const apkPath = `TV-APK/Nimbus.Player.TV-${pair.date}-v${pair.versionCode}.apk`;
  const notesPath = `TV-APK/Nimbus.Player.TV-${pair.date}-v${pair.versionCode}.md`;
  const apkBytes = Buffer.from('synthetic APK payload');
  const digest = createHash('sha256').update(apkBytes).digest('hex');
  const before = 'a'.repeat(40);
  const after = 'b'.repeat(40);
  const temporaryTag = 'untagged-190cc70001ec675db849';
  const temporaryHtmlUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/tag/${temporaryTag}`;
  const temporaryAssetUrl = `https://github.com/${PUBLIC_REPOSITORY}/releases/download/${temporaryTag}/Nimbus-Player-TV-v${pair.versionCode}.apk`;
  const asset = {
    id: 73,
    url: `https://api.github.com/repos/${PUBLIC_REPOSITORY}/releases/assets/73`,
    label: null,
    name: `Nimbus-Player-TV-v${pair.versionCode}.apk`,
    size: apkBytes.length,
    digest: `sha256:${digest}`,
    state: 'uploaded',
    browser_download_url: temporaryAssetUrl,
    content_type: 'application/vnd.android.package-archive',
  };
  let publishPatchCount = 0;
  let published = false;

  function release(draft) {
    return {
      id: 42,
      tag_name: `nimbus-tv-stable-v${pair.versionCode}`,
      name: `Nimbus Player TV v${pair.date}`,
      body: 'Synthetic release notes.',
      draft,
      prerelease: false,
      target_commitish: after,
      html_url: draft
        ? temporaryHtmlUrl
        : `https://github.com/${PUBLIC_REPOSITORY}/releases/tag/nimbus-tv-stable-v${pair.versionCode}`,
      assets: [asset],
    };
  }

  function apiResponse(status, body) {
    return {
      code: 0,
      stdout: `HTTP/1.1 ${status} Synthetic\r\nContent-Type: application/json\r\n\r\n${body === null ? '' : JSON.stringify(body)}`,
    };
  }

  const run = async (file, args, { input } = {}) => {
    if (file === 'git') {
      if (args[0] === 'rev-parse') return { code: 0, stdout: `${after}\n` };
      if (args[0] === 'merge-base') return { code: 0, stdout: '' };
      if (args[0] === 'diff') {
        return {
          code: 0,
          stdout: Buffer.from(`A\0${apkPath}\0A\0${notesPath}\0`),
        };
      }
    }
    if (file === 'apksigner') return { code: 0, stdout: signerOutput };
    if (file === 'aapt' && args[1] === 'badging') return { code: 0, stdout: inspection.badgingOutput };
    if (file === 'aapt' && args[1] === 'xmltree') return { code: 0, stdout: inspection.xmlOutput };
    if (file !== 'gh') throw new Error(`Unexpected synthetic command: ${file}`);

    const method = args[args.indexOf('--method') + 1];
    const endpoint = args.at(-1);
    if (method === 'GET' && endpoint === `repos/${PUBLIC_REPOSITORY}`) {
      return apiResponse(200, { full_name: PUBLIC_REPOSITORY, private: false, visibility: 'public' });
    }
    if (method === 'GET' && endpoint === `repos/${PUBLIC_REPOSITORY}/git/ref/tags/nimbus-tv-stable-v${pair.versionCode}`) {
      return apiResponse(404, null);
    }
    if (method === 'GET' && endpoint === `repos/${PUBLIC_REPOSITORY}/releases?per_page=100&page=1`) {
      return apiResponse(200, []);
    }
    if (method === 'GET' && endpoint === `repos/${PUBLIC_REPOSITORY}/releases/tags/nimbus-tv-stable-v${pair.versionCode}`) {
      return apiResponse(404, null);
    }
    if (method === 'POST' && endpoint === `repos/${PUBLIC_REPOSITORY}/releases`) {
      const payload = JSON.parse(input);
      return apiResponse(201, {
        id: 42,
        tag_name: payload.tag_name,
        name: payload.name,
        body: payload.body,
        draft: true,
        prerelease: false,
        target_commitish: payload.target_commitish,
      });
    }
    if (method === 'POST' && endpoint.startsWith('https://uploads.github.com/')) {
      return apiResponse(201, asset);
    }
    if (method === 'GET' && endpoint === `repos/${PUBLIC_REPOSITORY}/releases/42`) {
      return apiResponse(200, release(published ? false : true));
    }
    if (method === 'GET' && endpoint === `repos/${PUBLIC_REPOSITORY}/releases/42/assets?per_page=100&page=1`) {
      return apiResponse(200, [asset]);
    }
    if (method === 'PATCH' && endpoint === `repos/${PUBLIC_REPOSITORY}/releases/42`) {
      publishPatchCount += 1;
      published = true;
      return apiResponse(200, { draft: false, prerelease: false });
    }
    throw new Error(`Unexpected synthetic GitHub API request: ${method} ${endpoint}`);
  };

  try {
    await mkdir(join(root, 'TV-APK'));
    await writeFile(join(root, apkPath), apkBytes);
    await writeFile(join(root, notesPath), 'Synthetic release notes.');
    const env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REPOSITORY: PUBLIC_REPOSITORY,
      GITHUB_REF: 'refs/heads/main',
      GITHUB_SHA: after,
      GITHUB_ACTOR: 'synthetic-user',
      GITHUB_TRIGGERING_ACTOR: 'synthetic-user',
      GITHUB_RUN_ATTEMPT: '1',
      NIMBUS_REPOSITORY_FULL_NAME: PUBLIC_REPOSITORY,
      NIMBUS_REPOSITORY_PRIVATE: 'false',
      NIMBUS_REPOSITORY_VISIBILITY: 'public',
      NIMBUS_SENDER_TYPE: 'User',
      NIMBUS_SENDER_LOGIN: 'synthetic-user',
      NIMBUS_PUSH_CREATED: 'false',
      NIMBUS_PUSH_DELETED: 'false',
      NIMBUS_PUSH_FORCED: 'false',
      NIMBUS_PUSH_HAS_INSTALLATION: 'false',
    };

    await assert.rejects(runRelease({
      mode: 'publish',
      root,
      before,
      after,
      run,
      tools: { apksigner: 'apksigner', aapt: 'aapt' },
      env,
    }), /APK asset does not match/);
    assert.equal(publishPatchCount, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
