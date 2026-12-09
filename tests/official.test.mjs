import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveDownloadUrl, selectCatalogPackage } from '../scripts/official.mjs';
import { findUpdate, selectFileUrl } from '../scripts/store-delivery.mjs';

const productId = '9PLM9XGG6VKS';
const categoryId = '11111111-2222-3333-4444-555555555555';
const hash = Buffer.alloc(32, 0xab);
function packageEntry(version, architecture = 'x64', fields = {}) {
  return {
    PackageFullName: `OpenAI.Codex_${version}_${architecture}__2p2nqsd0c76g0`, HashAlgorithm: 'SHA256',
    Hash: hash.toString('base64'), MaxDownloadSizeInBytes: 8192, PackageFormat: 'Msix', ...fields,
  };
}
function catalog(...packages) {
  return { Products: [{
    ProductId: productId, DisplaySkuAvailabilities: [{ Sku: { Properties: {
      FulfillmentData: { WuCategoryId: categoryId }, Packages: packages,
    } } }],
  }] };
}

test('select the highest numerical x64 package from the specified store product', () => {
  const p = selectCatalogPackage(catalog(packageEntry('1.9.0.0'), packageEntry('1.10.0.0'),
    packageEntry('2.1.0.0', 'arm64')), productId);
  assert.equal(p.version, '1.10.0.0');
  assert.equal(p.sha256, hash.toString('hex'));
  assert.equal(p.categoryId, categoryId);
  assert.equal(p.architecture, 'x64');
  assert.equal(p.size, 8192);
  assert.throws(() => selectCatalogPackage(catalog(packageEntry('1.2.3.4')), 'OTHER'), /not found/);
  assert.throws(() => selectCatalogPackage(catalog(packageEntry('1.2.3.4', 'arm64')), productId), /not found/);
});

test('reject incomplete or conflicting trusted metadata', () => {
  for (const overrides of [{ Hash: hash.toString('base64') + '?' }, { HashAlgorithm: 'SHA1' },
    { MaxDownloadSizeInBytes: -1 }, { MaxDownloadSizeInBytes: 9e10 }]) {
    assert.throws(() => selectCatalogPackage(catalog(packageEntry('1.0.0.0', 'x64', overrides)), productId));
  }
  assert.throws(() => selectCatalogPackage(catalog(packageEntry('1.0.0.0'),
    packageEntry('1.0.0.0', 'x64', { MaxDownloadSizeInBytes: 8193 })), productId), /conflicting/);
});

test('full-release selection binds each architecture to the announced Store version', () => {
  const store = catalog(packageEntry('1.0.0.0'), packageEntry('1.0.0.0', 'arm64'),
    packageEntry('2.0.0.0', 'arm64'));
  assert.equal(selectCatalogPackage(store, productId, 'arm64', '1.0.0.0').packageFullName,
    packageEntry('1.0.0.0', 'arm64').PackageFullName);
  assert.throws(() => selectCatalogPackage(store, productId, 'x64', '2.0.0.0'), /not found/);
});

test('bind the FE3 update identity to the exact package, even when XML is escaped', () => {
  const name = packageEntry('1.0.0.0').PackageFullName;
  const block = (packageName, revision) => `<UpdateInfo><Xml>&lt;UpdateIdentity RevisionNumber=&quot;${revision}&quot; UpdateID=&quot;${categoryId}&quot; /&gt;&lt;App PackageMoniker=&quot;${packageName}&quot; /&gt;</Xml></UpdateInfo>`;
  assert.deepEqual(findUpdate(block('different-package', 7) + block(name, 9), name),
    { id: categoryId, revision: '9' });
  assert.throws(() => findUpdate(block('different-package', 7), name), /not returned/);
});

test('select an official delivery host and reject unrelated files or URLs containing credentials', () => {
  const path = '/filestreamingservice/files/example';
  const other = 'https://dl.delivery.mp.microsoft.com' + path;
  const preferred = 'http://tlu.dl.delivery.mp.microsoft.com' + path + '?a=1&b=2';
  assert.equal(selectFileUrl(`<Url>${other}</Url><Url>${preferred.replace('&', '&amp;')}</Url>`), preferred);
  for (const value of [
    'https://dl.delivery.mp.microsoft.com.example.org' + path,
    'https://bad:pw@dl.delivery.mp.microsoft.com' + path,
    'http://dl.delivery.mp.microsoft.com:8000' + path,
    'https://tlu.dl.delivery.mp.microsoft.com/unrelated',
  ]) assert.throws(() => selectFileUrl(`<Url>${value}</Url>`), /no trusted/);
});

test('validate package identity before requesting a download URL', async () => {
  const p = selectCatalogPackage(catalog(packageEntry('1.0.0.0')), productId);
  await assert.rejects(resolveDownloadUrl({ ...p, categoryId: 'broken' }), /Invalid Windows/);
  await assert.rejects(resolveDownloadUrl({ ...p, architecture: 'arm64' }), /Invalid Windows/);
});
