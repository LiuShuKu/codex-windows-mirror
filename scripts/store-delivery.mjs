import https from 'node:https';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const endpoint = 'https://fe3.delivery.mp.microsoft.com/ClientWebService/client.asmx';
const namespace = 'http://www.microsoft.com/SoftwareDistribution/Server/ClientWebService';
// Microsoft Update uses its own root. Restrict that trust anchor to FE3.
const microsoftRoot = readFileSync(new URL('./certs/microsoft-root-ca-2011.pem', import.meta.url));
const device = [
  'E:BranchReadinessLevel=CB', 'CurrentBranch=rs_prerelease', 'FlightRing=Retail', 'AttrDataVer=21',
  'InstallLanguage=en-US', 'OSUILocale=en-US', 'InstallationType=Client', 'FlightingBranchName=external',
  'OSSkuId=48', 'FlightContent=Branch', 'App=WU', 'AppVer=10.0.22621.900', 'OSArchitecture=AMD64',
  'UpdateManagementGroup=2', 'IsFlightingEnabled=0', 'IsDeviceRetailDemo=0', 'TelemetryLevel=3',
  'OSVersion=10.0.22621.900', 'DeviceFamily=Windows.Desktop',
].join('&amp;');
const knownUpdates = [
    1, 2, 3, 11, 19, 544, 549, 2359974, 2359977, 5169044, 8788830, 23110993, 23110994, 54341900,
    54343656, 59830006, 59830007, 59830008, 60484010, 62450018, 62450019, 62450020, 66027979,
    66053150, 97657898, 98822896, 98959022, 98959023, 98959024, 98959025, 98959026, 104433538,
    104900364, 105489019, 117765322, 129905029, 130040031, 132387090, 132393049, 133399034,
    138537048, 140377312, 143747671, 158941041, 158941042, 158941043, 158941044, 159123858,
    159130928, 164836897, 164847386, 164848327, 164852241, 164852246, 164852252, 164852253,
];

function envelope(action, url, body) {
  const now = new Date();
  const expires = new Date(now.getTime() + 300000);
  return `<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://www.w3.org/2005/08/addressing">
  <s:Header>
    <a:Action s:mustUnderstand="1">${namespace}/${action}</a:Action>
    <a:MessageID>urn:uuid:${randomUUID()}</a:MessageID><a:To s:mustUnderstand="1">${url}</a:To>
    <o:Security s:mustUnderstand="1" xmlns:o="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
      <Timestamp xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd"><Created>${now.toISOString()}</Created><Expires>${expires.toISOString()}</Expires></Timestamp>
      <wuws:WindowsUpdateTicketsToken wsu:id="ClientMSA" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd" xmlns:wuws="http://schemas.microsoft.com/msus/2014/10/WindowsUpdateAuthorization"><TicketType Name="MSA" Version="1.0" Policy="MBI"><User/></TicketType></wuws:WindowsUpdateTicketsToken>
    </o:Security>
  </s:Header><s:Body>${body}</s:Body></s:Envelope>`;
}

async function call(action, body, url = endpoint) {
  const requestBody = envelope(action, url, body);
  const response = await new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST', ca: microsoftRoot, signal: AbortSignal.timeout(45000),
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8', 'Content-Length': Buffer.byteLength(requestBody) },
    }, resolve);
    req.on('error', error => reject(new Error(`Microsoft ${action}: ${error.code || error.name}`)));
    req.end(requestBody);
  });
  if (response.statusCode !== 200) {
    response.destroy();
    throw new Error(`Microsoft ${action}: HTTP ${response.statusCode}`);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response) {
    length += chunk.length;
    if (length > 2 * 1024 * 1024) throw new Error(`Microsoft ${action}: response exceeds 2 MiB`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function unescapeXml(text) {
  const entities = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
  return text.replace(/&(lt|gt|quot|apos|amp);/g, (_, entity) => entities[entity]);
}

export function findUpdate(syncResponse, name) {
  for (const block of unescapeXml(syncResponse).matchAll(/<UpdateInfo>([\s\S]*?)<\/UpdateInfo>/g)) {
    if (!block[1].includes(`PackageMoniker="${name}"`)) continue;
    const identity = /<UpdateIdentity\s+[^>]+>/.exec(block[1])?.[0] ?? '';
    const id = /\bUpdateID="([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})"/i.exec(identity)?.[1];
    const revision = /\bRevisionNumber="(\d+)"/.exec(identity)?.[1];
    if (id && revision) return { id, revision };
  }
  throw new Error('Microsoft SyncUpdates: requested MSIX not returned');
}

export function isStoreFileUrl(url) {
  return (url.protocol === 'http:' || url.protocol === 'https:') &&
    !url.port && !url.username && !url.password &&
    (url.hostname === 'dl.delivery.mp.microsoft.com' || url.hostname.endsWith('.dl.delivery.mp.microsoft.com')) &&
    url.pathname.startsWith('/filestreamingservice/files/');
}

export function selectFileUrl(response) {
  let fallback;
  for (const match of response.matchAll(/<Url>([^<]+)<\/Url>/g)) {
    const value = unescapeXml(match[1]).trim();
    if (!URL.canParse(value)) continue;
    const url = new URL(value);
    if (!isStoreFileUrl(url)) continue;
    if (url.hostname.startsWith('tlu.')) return url.href;
    fallback ??= url.href;
  }
  if (!fallback) throw new Error('Microsoft GetExtendedUpdateInfo2: no trusted file URL');
  return fallback;
}

export async function resolveStoreUrl(name, category) {
  const cookieResponse = await call('GetCookie', `<GetCookie xmlns="${namespace}">
    <oldCookie/><lastChange>2015-10-21T17:01:07.1472913Z</lastChange><currentTime>${new Date().toISOString()}</currentTime><protocolVersion>1.40</protocolVersion>
  </GetCookie>`);
  const cookie = /<EncryptedData>([a-z\d+/=]+)<\/EncryptedData>/i.exec(cookieResponse)?.[1];
  if (!cookie) throw new Error('Microsoft GetCookie: no session returned');
  const ids = knownUpdates.map(id => `<int>${id}</int>`).join('');
  const sync = await call('SyncUpdates', `<SyncUpdates xmlns="${namespace}">
    <cookie><Expiration>2045-03-11T02:02:48Z</Expiration><EncryptedData>${cookie}</EncryptedData></cookie>
    <parameters><ExpressQuery>false</ExpressQuery><InstalledNonLeafUpdateIDs>${ids}</InstalledNonLeafUpdateIDs>
      <OtherCachedUpdateIDs/><SkipSoftwareSync>false</SkipSoftwareSync><NeedTwoGroupOutOfScopeUpdates>true</NeedTwoGroupOutOfScopeUpdates>
      <FilterAppCategoryIds><CategoryIdentifier><Id>${category}</Id></CategoryIdentifier></FilterAppCategoryIds>
      <TreatAppCategoryIdsAsInstalled>true</TreatAppCategoryIdsAsInstalled><AlsoPerformRegularSync>false</AlsoPerformRegularSync>
      <ComputerSpec/><ExtendedUpdateInfoParameters><XmlUpdateFragmentTypes><XmlUpdateFragmentType>Extended</XmlUpdateFragmentType></XmlUpdateFragmentTypes><Locales><string>en-US</string><string>en</string></Locales></ExtendedUpdateInfoParameters>
      <ClientPreferredLanguages><string>en-US</string></ClientPreferredLanguages>
      <ProductsParameters><SyncCurrentVersionOnly>false</SyncCurrentVersionOnly><DeviceAttributes>${device}</DeviceAttributes><CallerAttributes>Interactive=1;IsSeeker=0;</CallerAttributes><Products/></ProductsParameters>
    </parameters></SyncUpdates>`);
  const { id, revision } = findUpdate(sync, name);
  const info = await call('GetExtendedUpdateInfo2', `<GetExtendedUpdateInfo2 xmlns="${namespace}">
    <updateIDs><UpdateIdentity><UpdateID>${id}</UpdateID><RevisionNumber>${revision}</RevisionNumber></UpdateIdentity></updateIDs>
    <infoTypes><XmlUpdateFragmentType>FileUrl</XmlUpdateFragmentType><XmlUpdateFragmentType>FileDecryption</XmlUpdateFragmentType></infoTypes>
    <deviceAttributes>${device}</deviceAttributes></GetExtendedUpdateInfo2>`, endpoint + '/secured');
  return selectFileUrl(info);
}
