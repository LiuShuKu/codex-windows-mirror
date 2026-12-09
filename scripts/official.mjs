// Windows stable x64. URLs for package bytes are obtained only when needed.
import { resolveStoreUrl } from './store-delivery.mjs';

const releaseURL = 'https://persistent.oaistatic.com/codex-app-prod/windows-store-update.json';
const catalogURL = 'https://displaycatalog.mp.microsoft.com/v7.0/products';
const msixName = /^OpenAI\.Codex_(\d{1,5}\.\d{1,5}\.\d{1,5}\.\d{1,5})_x64__2p2nqsd0c76g0$/;
const categoryIdFormat = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const maxPackageSize = 1200 * 1024 * 1024;

async function readJSON(url, label) {
  let response;
  try {
    response = await fetch(url, {
      redirect: 'error', signal: AbortSignal.timeout(45000), headers: { Accept: 'application/json' },
    });
  } catch (error) {
    throw new Error(`${label}: connection failed (${error.cause?.code || error.name})`);
  }
  if (!response.ok) throw new Error(`${label}: HTTP ${response.status}`);
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > 2 * 1024 * 1024) throw new Error(`${label}: response exceeds 2 MiB`);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function compareVersions(left, right) {
  const a = left.split('.').map(Number);
  const b = right.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function selectCatalogPackage(catalog, productId) {
  let best;
  for (const product of catalog.Products ?? []) {
    if (product.ProductId !== productId) continue;
    for (const entry of product.DisplaySkuAvailabilities ?? []) {
      const properties = entry.Sku?.Properties;
      const categoryId = properties?.FulfillmentData?.WuCategoryId;
      if (!categoryIdFormat.test(categoryId || '')) continue;
      for (const pkg of properties.Packages ?? []) {
        const name = pkg.PackageFullName;
        const version = msixName.exec(name)?.[1];
        if (!version || pkg.PackageFormat?.toLowerCase() !== 'msix') continue;
        const size = pkg.MaxDownloadSizeInBytes;
        if (!Number.isSafeInteger(size) || size < 1 || size > maxPackageSize) {
          throw new Error('Microsoft catalog: invalid x64 installer size');
        }
        const hash = pkg.Hash ?? '';
        const decoded = Buffer.from(hash, 'base64');
        if (pkg.HashAlgorithm?.toUpperCase() !== 'SHA256' || decoded.length !== 32 ||
            decoded.toString('base64') !== hash) {
          throw new Error('Microsoft catalog: missing or invalid SHA-256');
        }
        const sha256 = decoded.toString('hex');
        if (best?.version === version && (best.size !== size || best.sha256 !== sha256)) {
          throw new Error('Microsoft catalog: conflicting records for the same x64 package');
        }
        if (!best || compareVersions(version, best.version) > 0) {
          best = { version, architecture: 'x64', size, sha256, packageFullName: name, categoryId };
        }
      }
    }
  }
  if (!best) throw new Error('Microsoft catalog: official Codex x64 MSIX not found');
  return best;
}

export async function discoverPackage() {
  const release = await readJSON(releaseURL, 'OpenAI version manifest');
  if (release.schemaVersion !== 1 || release.packageIdentity !== 'OpenAI.Codex' ||
      !/^[a-z\d]{12}$/i.test(release.storeProductId ?? '')) {
    throw new Error('OpenAI version manifest: unsupported schema or package identity');
  }
  const url = new URL(catalogURL);
  url.search = new URLSearchParams({
    bigIds: release.storeProductId, market: 'US', languages: 'en-US,neutral',
  }).toString();
  return selectCatalogPackage(await readJSON(url, 'Microsoft product catalog'), release.storeProductId);
}

export async function resolveDownloadUrl(pkg) {
  if (pkg.architecture !== 'x64' || !msixName.test(pkg.packageFullName) ||
      !categoryIdFormat.test(pkg.categoryId)) throw new Error('Invalid Windows x64 package identity');
  return resolveStoreUrl(pkg.packageFullName, pkg.categoryId);
}
