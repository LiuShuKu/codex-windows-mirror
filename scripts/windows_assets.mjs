import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { discoverWindowsPair, resolveDownloadUrl } from './official.mjs';
import { downloadVerified } from './download.mjs';

async function cached(file, pkg) {
  const info = await stat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info || info.size !== pkg.size) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === pkg.sha256;
}

try {
  const [mode, version, output] = process.argv.slice(2);
  const data = await discoverWindowsPair();
  if (version && data.release.releaseVersion !== version) {
    throw new Error(`Microsoft Store currently serves ${data.release.releaseVersion}, requested ${version}`);
  }
  if (mode === 'collect' && output) {
    for (const pkg of Object.values(data.windows)) {
      const dest = join(output, pkg.packageFullName + '.Msix');
      if (await cached(dest, pkg)) continue;
      let lastError;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await downloadVerified(await resolveDownloadUrl(pkg), pkg, dest);
          lastError = undefined;
          break;
        } catch (error) {
          lastError = error;
        }
      }
      if (lastError) throw lastError;
    }
  } else if (mode !== 'probe') throw new Error('Expected probe or collect');
  console.log(JSON.stringify(data));
} catch (error) {
  console.error(String(error.message).replace(/https?:\/\/[^\s]+/gi, '[URL omitted]'));
  process.exitCode = 1;
}
