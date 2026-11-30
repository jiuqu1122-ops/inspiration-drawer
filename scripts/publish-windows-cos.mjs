import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import COS from 'cos-nodejs-sdk-v5';

const directory = process.argv[2] || 'dist-updater';
const manifestPath = path.join(directory, 'latest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const platform = manifest.platforms?.['windows-x86_64'];
const versionPattern = /^\d+\.\d+\.\d+$/;
assert.match(manifest.version, versionPattern);
const assetName = decodeURIComponent(new URL(platform.url).pathname.split('/').pop());
assert.match(assetName, /^[\w.-]+_x64-setup\.exe$/);
assert(assetName.includes(`_${manifest.version}_`), 'Installer and manifest versions differ');

const installerPath = path.join(directory, assetName);
const signature = readFileSync(`${installerPath}.sig`);
const size = statSync(installerPath).size;
const sha256 = await hashStream(createReadStream(installerPath));
assert.equal(signature.toString('utf8').trim(), platform.signature);
assert.equal(size, platform.size);
assert.equal(sha256, platform.sha256.toUpperCase());

const { COS_BUCKET: Bucket, COS_REGION: Region, TENCENTCLOUD_SECRET_ID: SecretId, TENCENTCLOUD_SECRET_KEY: SecretKey } = process.env;
assert(Bucket && Region && SecretId && SecretKey, 'Configure the COS bucket, region and upload credentials');
const cos = new COS({ SecretId, SecretKey, Timeout: 600_000 });
const host = `${Bucket}.cos.${Region}.myqcloud.com`;
const publicUrl = (key) => `https://${host}/${key}`;
const prefix = 'downloads/windows';
const installerKey = `${prefix}/releases/v${manifest.version}/${assetName}`;
const websiteKey = `${prefix}/Inspiration-Harness-x64-setup.exe`;
const indexKey = `${prefix}/latest.json`;
const versionedCache = 'public, max-age=31536000, immutable';
const latestCache = 'public, max-age=0, must-revalidate';
const put = (Key, Body, ContentLength, metadata) =>
  cos.putObject({ Bucket, Region, Key, Body, ContentLength, ACL: 'public-read', ...metadata });
const publicResponse = (key, options) =>
  fetch(publicUrl(key), { signal: AbortSignal.timeout(600_000), ...options });

const oldIndex = await publicResponse(indexKey, { cache: 'no-store' });
if (oldIndex.ok) {
  const existing = await oldIndex.json();
  assert.match(existing.version, versionPattern);
  const incomingParts = manifest.version.split('.').map(Number);
  const existingParts = existing.version.split('.').map(Number);
  const firstDifference = incomingParts.findIndex((part, index) => part !== existingParts[index]);
  assert(firstDifference === -1 || incomingParts[firstDifference] > existingParts[firstDifference],
    `COS already advertises the newer version ${existing.version}`);
} else {
  assert.equal(oldIndex.status, 404, 'Could not read the current COS update index');
}

const binaryMetadata = {
  ContentType: 'application/octet-stream',
  ContentDisposition: `attachment; filename="${assetName}"`,
  Headers: { 'x-cos-meta-sha256': sha256 },
};
const existing = await publicResponse(installerKey, { method: 'HEAD' });
if (existing.status === 404) {
  await put(installerKey, createReadStream(installerPath), size, { ...binaryMetadata, CacheControl: versionedCache });
} else {
  assert(existing.ok, `Could not inspect the versioned installer: HTTP ${existing.status}`);
}
const remoteInstaller = await publicResponse(installerKey);
assert(remoteInstaller.ok, `Versioned installer is not downloadable: HTTP ${remoteInstaller.status}`);
assert.equal(await hashStream(remoteInstaller.body), sha256, 'The COS installer bytes differ from the signed release');
console.log(`Verified signed installer: ${publicUrl(installerKey)}`);

await put(`${installerKey}.sig`, signature, signature.length, {
  ContentType: 'text/plain; charset=utf-8', CacheControl: versionedCache,
});
const remoteSignature = await publicResponse(`${installerKey}.sig`);
assert(remoteSignature.ok && Buffer.from(await remoteSignature.arrayBuffer()).equals(signature));

await cos.putObjectCopy({
  Bucket, Region, Key: websiteKey, CopySource: `${host}/${installerKey}`,
  ACL: 'public-read', MetadataDirective: 'Replaced', CacheControl: latestCache,
  ...binaryMetadata,
});
const website = await publicResponse(websiteKey, { method: 'HEAD', cache: 'no-store' });
assert(website.ok, `Website installer is not downloadable: HTTP ${website.status}`);
assert.equal(Number(website.headers.get('content-length')), size);
assert.equal(website.headers.get('x-cos-meta-sha256'), sha256);

const cosSource = { name: '腾讯云 COS', url: publicUrl(installerKey) };
const githubSource = {
  name: 'GitHub Release',
  url: `https://github.com/${process.env.GITHUB_REPOSITORY || 'jiuqu1122-ops/inspiration-drawer'}/releases/download/v${manifest.version}/${assetName}`,
};
const urls = [cosSource, githubSource];
manifest.urls = urls;
Object.assign(platform, { url: cosSource.url, urls });
const published = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
await put(indexKey, published, published.length, {
  ContentType: 'application/json; charset=utf-8', CacheControl: latestCache,
});
const remoteIndex = await publicResponse(indexKey, { cache: 'no-store' });
assert(remoteIndex.ok && Buffer.from(await remoteIndex.arrayBuffer()).equals(published));
writeFileSync(manifestPath, published);
console.log(`Verified update index: ${publicUrl(indexKey)}`);
console.log(`Verified website installer: ${publicUrl(websiteKey)}`);

async function hashStream(stream) {
  const hash = createHash('sha256');
  for await (const chunk of stream) {
    hash.update(chunk);
  }
  return hash.digest('hex').toUpperCase();
}
