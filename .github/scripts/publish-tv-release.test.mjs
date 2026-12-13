import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ANDROID_BUILD_TOOLS_VERSION,
  ANDROID_PACKAGE,
  OFFICIAL_SIGNER_SHA256,
  buildReleasePlan,
  findAndroidBuildToolsTool,
  inspectApk,
  parseApkInspection,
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
