import { createHash, createHmac } from 'node:crypto';
import net from 'node:net';
import type { GarageClusterInfo } from '../types/k8s.js';
import { DEFAULT_S3_PORT } from '../utils/validation.js';
import { spawnKubectlProcess } from './kubectl.js';

export interface S3Credentials {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface S3ObjectSummary {
  key: string;
  size: number;
  etag?: string;
  lastModified?: string;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeS3KeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => encodeRfc3986(segment))
    .join('/');
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

export function signS3Request(params: {
  method: string;
  url: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payload?: Buffer | string;
  extraHeaders?: Record<string, string>;
  now?: Date;
}): Record<string, string> {
  const parsed = new URL(params.url);
  const { amzDate, dateStamp } = formatAmzDate(params.now ?? new Date());
  const payloadHash = sha256Hex(params.payload ?? '');

  const headers: Record<string, string> = {
    host: parsed.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };

  if (params.extraHeaders) {
    for (const [k, v] of Object.entries(params.extraHeaders)) {
      headers[k.toLowerCase()] = v.trim();
    }
  }

  const sortedHeaderKeys = Object.keys(headers).sort();
  const canonicalHeaders =
    sortedHeaderKeys.map((k) => `${k}:${headers[k]}`).join('\n') + '\n';
  const signedHeaders = sortedHeaderKeys.join(';');

  // Canonical query string sorted by encoded key then value
  const queryPairs: Array<[string, string]> = [];
  parsed.searchParams.forEach((value, key) => {
    queryPairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  });
  queryPairs.sort((a, b) =>
    a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
  );
  const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join('&');

  const canonicalRequest = [
    params.method.toUpperCase(),
    parsed.pathname || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${params.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  return {
    ...headers,
    Authorization: `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTag(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return match?.[1] !== undefined ? unescapeXml(match[1]) : null;
}

export function parseListObjectsV2Xml(xml: string): {
  objects: S3ObjectSummary[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
} {
  const objects: S3ObjectSummary[] = [];
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;

  while ((match = contentsRegex.exec(xml)) !== null) {
    const block = match[1] ?? '';
    const key = extractXmlTag(block, 'Key');
    if (key === null) continue;
    const sizeStr = extractXmlTag(block, 'Size') ?? '0';
    const etag = extractXmlTag(block, 'ETag') ?? undefined;
    const lastModified = extractXmlTag(block, 'LastModified') ?? undefined;
    objects.push({
      key,
      size: Number.parseInt(sizeStr, 10) || 0,
      ...(etag ? { etag: etag.replace(/^"+|"+$/g, '') } : {}),
      ...(lastModified ? { lastModified } : {}),
    });
  }

  const isTruncated =
    (extractXmlTag(xml, 'IsTruncated') ?? '').toLowerCase() === 'true';
  const nextContinuationToken = extractXmlTag(xml, 'NextContinuationToken');

  return {
    objects,
    isTruncated,
    nextContinuationToken,
  };
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export async function listS3Objects(
  creds: S3Credentials,
  bucket: string,
): Promise<S3ObjectSummary[]> {
  const base = trimTrailingSlash(creds.endpoint);
  const all: S3ObjectSummary[] = [];
  let token: string | null = null;

  while (true) {
    const query = new URLSearchParams({ 'list-type': '2' });
    if (token) query.set('continuation-token', token);
    const url = `${base}/${encodeRfc3986(bucket)}?${query.toString()}`;
    const headers = signS3Request({
      method: 'GET',
      url,
      region: creds.region,
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
    });

    const resp = await fetch(url, { method: 'GET', headers });
    const body = await resp.text();
    if (!resp.ok) {
      throw new Error(
        `Error S3 listando bucket "${bucket}" (HTTP ${resp.status}): ${body.slice(0, 200)}`,
      );
    }

    const parsed = parseListObjectsV2Xml(body);
    all.push(...parsed.objects);

    if (!parsed.isTruncated || !parsed.nextContinuationToken) {
      break;
    }
    token = parsed.nextContinuationToken;
  }

  return all;
}

export async function getS3Object(
  creds: S3Credentials,
  bucket: string,
  key: string,
): Promise<{ data: Buffer; contentType: string | null; etag: string | null }> {
  const base = trimTrailingSlash(creds.endpoint);
  const url = `${base}/${encodeRfc3986(bucket)}/${encodeS3KeyPath(key)}`;
  const headers = signS3Request({
    method: 'GET',
    url,
    region: creds.region,
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
  });

  const resp = await fetch(url, { method: 'GET', headers });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(
      `Error S3 descargando "${bucket}/${key}" (HTTP ${resp.status}): ${text.slice(0, 200)}`,
    );
  }

  const arrayBuf = await resp.arrayBuffer();
  return {
    data: Buffer.from(arrayBuf),
    contentType: resp.headers.get('content-type'),
    etag: resp.headers.get('etag')?.replace(/^"+|"+$/g, '') ?? null,
  };
}

export async function putS3Object(
  creds: S3Credentials,
  bucket: string,
  key: string,
  data: Buffer,
  contentType?: string | null,
): Promise<void> {
  const base = trimTrailingSlash(creds.endpoint);
  const url = `${base}/${encodeRfc3986(bucket)}/${encodeS3KeyPath(key)}`;
  const extraHeaders: Record<string, string> = {};
  if (contentType) {
    extraHeaders['content-type'] = contentType;
  }

  const headers = signS3Request({
    method: 'PUT',
    url,
    region: creds.region,
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    payload: data,
    extraHeaders,
  });

  const resp = await fetch(url, {
    method: 'PUT',
    headers,
    body: new Uint8Array(data),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(
      `Error S3 subiendo "${bucket}/${key}" (HTTP ${resp.status}): ${text.slice(0, 200)}`,
    );
  }
}

export interface S3MultipartUploadSummary {
  key: string;
  uploadId: string;
}

export function parseListMultipartUploadsXml(
  xml: string,
): S3MultipartUploadSummary[] {
  const uploads: S3MultipartUploadSummary[] = [];
  const uploadRegex = /<Upload>([\s\S]*?)<\/Upload>/g;
  let match: RegExpExecArray | null;

  while ((match = uploadRegex.exec(xml)) !== null) {
    const block = match[1] ?? '';
    const key = extractXmlTag(block, 'Key');
    const uploadId = extractXmlTag(block, 'UploadId');
    if (key !== null && uploadId) {
      uploads.push({ key, uploadId });
    }
  }

  return uploads;
}

export async function deleteS3Object(
  creds: S3Credentials,
  bucket: string,
  key: string,
): Promise<void> {
  const base = trimTrailingSlash(creds.endpoint);
  const url = `${base}/${encodeRfc3986(bucket)}/${encodeS3KeyPath(key)}`;
  const headers = signS3Request({
    method: 'DELETE',
    url,
    region: creds.region,
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
  });

  const resp = await fetch(url, { method: 'DELETE', headers });
  if (!resp.ok && resp.status !== 204 && resp.status !== 404) {
    const text = await resp.text();
    throw new Error(
      `Error S3 eliminando "${bucket}/${key}" (HTTP ${resp.status}): ${text.slice(0, 200)}`,
    );
  }
}

export async function listS3MultipartUploads(
  creds: S3Credentials,
  bucket: string,
): Promise<S3MultipartUploadSummary[]> {
  const base = trimTrailingSlash(creds.endpoint);
  const url = `${base}/${encodeRfc3986(bucket)}?uploads=`;
  const headers = signS3Request({
    method: 'GET',
    url,
    region: creds.region,
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
  });

  const resp = await fetch(url, { method: 'GET', headers });
  if (!resp.ok) {
    return [];
  }
  const body = await resp.text();
  return parseListMultipartUploadsXml(body);
}

export async function abortS3MultipartUpload(
  creds: S3Credentials,
  bucket: string,
  key: string,
  uploadId: string,
): Promise<void> {
  const base = trimTrailingSlash(creds.endpoint);
  const query = new URLSearchParams({ uploadId });
  const url = `${base}/${encodeRfc3986(bucket)}/${encodeS3KeyPath(key)}?${query.toString()}`;
  const headers = signS3Request({
    method: 'DELETE',
    url,
    region: creds.region,
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
  });

  const resp = await fetch(url, { method: 'DELETE', headers });
  if (!resp.ok && resp.status !== 204 && resp.status !== 404) {
    const text = await resp.text();
    throw new Error(
      `Error S3 abortando subida multiparte "${bucket}/${key}" (HTTP ${resp.status}): ${text.slice(0, 200)}`,
    );
  }
}

function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        reject(new Error('No se pudo asignar un puerto local libre.'));
        return;
      }
      const { port } = addr;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Opens a temporary `kubectl port-forward` to a Garage S3 Service or Pod
 * so S3 operations work even when the cluster is in ClusterIP or Closed mode.
 */
export async function withS3PortForward<T>(
  params: {
    namespace: string;
    serviceName?: string;
    podName?: string;
    remotePort?: number;
  },
  fn: (localEndpoint: string) => Promise<T>,
): Promise<T> {
  const target = params.podName
    ? `pod/${params.podName}`
    : params.serviceName
      ? `service/${params.serviceName}`
      : null;
  if (!target) {
    throw new Error('Se requiere serviceName o podName para abrir port-forward.');
  }

  const localPort = await findFreeLocalPort();
  const remotePort = params.remotePort ?? DEFAULT_S3_PORT;
  const child = spawnKubectlProcess([
    '-n',
    params.namespace,
    'port-forward',
    target,
    `${localPort}:${remotePort}`,
  ]);

  let stderr = '';
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      const timer = setTimeout(() => {
        done(
          new Error(
            `Tiempo agotado abriendo port-forward a ${params.namespace}/${target}: ${stderr}`,
          ),
        );
      }, 15_000);

      child.stdout?.on('data', (chunk: Buffer) => {
        if (/Forwarding from/i.test(chunk.toString('utf8'))) {
          done();
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => done(err));
      child.on('close', (code) => {
        if (!settled) {
          done(
            new Error(
              `port-forward terminó inesperadamente (código ${code}): ${stderr}`,
            ),
          );
        }
      });
    });

    return await fn(`http://127.0.0.1:${localPort}`);
  } finally {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
}

export async function withClusterS3Endpoint<T>(
  cluster: GarageClusterInfo,
  fn: (endpoint: string) => Promise<T>,
): Promise<T> {
  if (cluster.exposureType === 'Closed') {
    const activePod =
      cluster.members.find((m) => m.ready)?.podName ??
      cluster.members[0]?.podName;
    if (!activePod) {
      throw new Error(
        `El clúster "${cluster.name}" está en modo Closed y no tiene ningún pod activo para port-forward.`,
      );
    }
    return withS3PortForward(
      {
        namespace: cluster.namespace,
        podName: activePod,
      },
      fn,
    );
  }

  return withS3PortForward(
    {
      namespace: cluster.namespace,
      serviceName: cluster.s3ServiceName,
    },
    fn,
  );
}
