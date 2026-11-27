import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  exportClusterEnvFile,
  parseBucketInfo,
  parseBucketList,
  parseKeyInfo,
  parseKeyList,
  setClusterExposureType,
} from '../src/services/access.js';
import { resolveClusterEndpoints } from '../src/services/clusters.js';
import { setKubectlExecutorForTesting } from '../src/services/kubectl.js';
import {
  parseListMultipartUploadsXml,
  parseListObjectsV2Xml,
  signS3Request,
} from '../src/services/s3Client.js';
import type { GarageClusterInfo } from '../src/types/k8s.js';

test('parsers de buckets y keys interpretan la salida CLI de Garage', () => {
  const bucketList = parseBucketList(`
ID                                                                Global aliases    Local aliases
4a2f00112233445566778899aabbccdd4a2f00112233445566778899aabbccdd  mi-bucket, fotos
`);
  assert.equal(bucketList.length, 1);
  assert.deepEqual(bucketList[0]?.globalAliases, ['mi-bucket', 'fotos']);

  // Formato Garage v2.1.0 con columna Created (fecha YYYY-MM-DD) y logs INFO
  const bucketListV2 = parseBucketList(`
2026-11-27T19:05:57.318122Z  INFO garage_net::netapp: Connected to 127.0.0.1:3901
ID                                                                Created     Global aliases    Local aliases
4a2f00112233445566778899aabbccdd4a2f00112233445566778899aabbccdd  2026-11-27  media-bucket
1122334455667788                                                  2026-11-27  fotos, backups
`);
  assert.equal(bucketListV2.length, 2);
  assert.deepEqual(bucketListV2[0]?.globalAliases, ['media-bucket']);
  assert.deepEqual(bucketListV2[1]?.globalAliases, ['fotos', 'backups']);

  const bucketInfo = parseBucketInfo(`
Bucket: 4a2f00112233445566778899aabbccdd4a2f00112233445566778899aabbccdd
Size: 1.5 MiB (1572864 B)
Objects: 12
Unfinished multipart uploads: 0

Global aliases:
  mi-bucket

Key permissions:
Permissions  Key ID                Key name
RWO          GK1122334455667788    app-main
R            GK9988776655443322    app-reader
`);
  assert.equal(bucketInfo.objects, 12);
  assert.equal(bucketInfo.bytes, 1572864);
  assert.deepEqual(bucketInfo.globalAliases, ['mi-bucket']);
  assert.equal(bucketInfo.keys.length, 2);
  assert.equal(bucketInfo.keys[0]?.owner, true);
  assert.equal(bucketInfo.keys[1]?.write, false);

  const keyList = parseKeyList(`
ID                  Created     Name        Expiration
GK1122334455667788  2026-11-27  app-main    never
`);
  assert.equal(keyList.length, 1);
  assert.equal(keyList[0]?.name, 'app-main');
  assert.equal(keyList[0]?.expiration, null);

  const keyInfo = parseKeyInfo(`
==== ACCESS KEY INFORMATION ====
Key name: app-main
Key ID: GK1122334455667788
Secret key: secret1234567890abcdef
Validity: valid
Expiration: never
Can create buckets: false

==== BUCKET PERMISSIONS ====
Permissions  Bucket ID                                                         Global aliases
RW           4a2f00112233445566778899aabbccdd4a2f00112233445566778899aabbccdd  mi-bucket
`);
  assert.equal(keyInfo.id, 'GK1122334455667788');
  assert.equal(keyInfo.secretKey, 'secret1234567890abcdef');
  assert.equal(keyInfo.buckets.length, 1);
  assert.equal(keyInfo.buckets[0]?.read, true);
  assert.equal(keyInfo.buckets[0]?.write, true);
  assert.equal(keyInfo.buckets[0]?.owner, false);
});

test('exportClusterEnvFile escribe el .env en el directorio indicado', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'k3g-env-test-'));
  try {
    const cluster: GarageClusterInfo = {
      name: 'media',
      namespace: 'mi-app',
      labelId: 'a1b2c3',
      replicationFactor: 1,
      desiredReplicas: 1,
      readyReplicas: 1,
      paused: false,
      health: 'Healthy',
      image: 'dxflrs/garage:v2.1.0',
      s3Region: 'garage',
      dataSize: '10Gi',
      metaSize: '1Gi',
      exposureType: 'ClusterIP',
      s3ServiceName: 'garage-media',
      headlessServiceName: 'garage-media-headless',
      clusterIp: '10.43.0.10',
      nodePort: null,
      nodeIp: '10.0.0.10',
      internalEndpointUrl: 'http://garage-media.mi-app.svc.cluster.local:3900',
      nodeEndpointUrl: 'http://10.0.0.10:3900',
      endpointUrl: 'http://garage-media.mi-app.svc.cluster.local:3900',
      labeledAgents: ['k3s-agent1'],
      members: [],
      createdAt: '',
    };

    const { filePath } = await exportClusterEnvFile({
      cluster,
      key: {
        id: 'GK1122334455667788',
        name: 'app-main',
        secretKey: 'supersecretkey',
        buckets: [],
      },
      bucketName: 'mi-bucket',
      targetDir: tmpDir,
    });

    const content = await readFile(filePath, 'utf8');
    assert.ok(content.includes('S3_ENDPOINT=http://garage-media.mi-app.svc.cluster.local:3900'));
    assert.ok(content.includes('S3_REGION=garage'));
    assert.ok(content.includes('S3_ACCESS_KEY_ID=GK1122334455667788'));
    assert.ok(content.includes('S3_SECRET_ACCESS_KEY=supersecretkey'));
    assert.ok(content.includes('S3_BUCKET=mi-bucket'));
    assert.ok(content.includes('S3_FORCE_PATH_STYLE=true'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('signS3Request y parseListObjectsV2Xml funcionan determinísticamente', () => {
  const headers = signS3Request({
    method: 'GET',
    url: 'http://127.0.0.1:3900/mi-bucket?list-type=2',
    region: 'garage',
    accessKeyId: 'GK11223344',
    secretAccessKey: 'my-secret-key',
    now: new Date('2026-11-27T12:00:00.000Z'),
  });

  assert.equal(headers['x-amz-date'], '20261127T120000Z');
  assert.ok(
    headers.Authorization?.startsWith(
      'AWS4-HMAC-SHA256 Credential=GK11223344/20261127/garage/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=',
    ),
  );

  const parsed = parseListObjectsV2Xml(`
    <ListBucketResult>
      <IsTruncated>true</IsTruncated>
      <NextContinuationToken>tok-123</NextContinuationToken>
      <Contents>
        <Key>docs/a &amp; b.pdf</Key>
        <Size>2048</Size>
        <ETag>&quot;abc123&quot;</ETag>
      </Contents>
    </ListBucketResult>
  `);
  assert.equal(parsed.isTruncated, true);
  assert.equal(parsed.nextContinuationToken, 'tok-123');
  assert.equal(parsed.objects.length, 1);
  assert.equal(parsed.objects[0]?.key, 'docs/a & b.pdf');
  assert.equal(parsed.objects[0]?.size, 2048);
  assert.equal(parsed.objects[0]?.etag, 'abc123');

  const uploads = parseListMultipartUploadsXml(`
    <ListMultipartUploadsResult>
      <Upload>
        <Key>videos/big &amp; file.mp4</Key>
        <UploadId>upload-xyz-123</UploadId>
      </Upload>
    </ListMultipartUploadsResult>
  `);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]?.key, 'videos/big & file.mp4');
  assert.equal(uploads[0]?.uploadId, 'upload-xyz-123');
});

test('exposición Closed, ClusterIP y NodePort calculan URLs DNS e IP de nodo y alternan Service', async () => {
  const nodes = [
    {
      name: 'k3s-agent1',
      roles: ['agent'],
      isControlPlane: false,
      ready: true,
      unschedulable: false,
      status: 'Ready',
      version: 'v1.31.2+k3s1',
      internalIp: '10.0.0.21',
      osImage: 'Ubuntu',
      labels: {},
      k3gClusterIds: ['a1b2c3'],
    },
  ];

  const closedEp = resolveClusterEndpoints({
    exposureType: 'Closed',
    s3ServiceName: 'garage-media',
    namespace: 'mi-app',
    clusterIp: null,
    nodePort: null,
    nodes,
    targetAgents: ['k3s-agent1'],
  });
  assert.equal(closedEp.endpointUrl, '');
  assert.equal(closedEp.internalEndpointUrl, null);
  assert.equal(closedEp.nodeEndpointUrl, null);
  assert.equal(closedEp.nodeIp, '10.0.0.21');

  const nodePortEp = resolveClusterEndpoints({
    exposureType: 'NodePort',
    s3ServiceName: 'garage-media',
    namespace: 'mi-app',
    clusterIp: '10.43.0.5',
    nodePort: 31420,
    nodes,
    targetAgents: ['k3s-agent1'],
  });
  assert.equal(nodePortEp.nodeEndpointUrl, 'http://10.0.0.21:31420');
  assert.equal(
    nodePortEp.internalEndpointUrl,
    'http://garage-media.mi-app.svc.cluster.local:3900',
  );

  const executed: string[] = [];
  setKubectlExecutorForTesting(async (args) => {
    const cmd = args.join(' ');
    executed.push(cmd);
    if (cmd.startsWith('-n mi-app get service garage-media')) {
      throw new Error('NotFound');
    }
    return { stdout: '', stderr: '', exitCode: 0 };
  });

  try {
    const cluster: GarageClusterInfo = {
      name: 'media',
      namespace: 'mi-app',
      labelId: 'a1b2c3',
      replicationFactor: 1,
      desiredReplicas: 1,
      readyReplicas: 1,
      paused: false,
      health: 'Healthy',
      image: 'dxflrs/garage:v2.1.0',
      s3Region: 'garage',
      dataSize: '10Gi',
      metaSize: '1Gi',
      exposureType: 'ClusterIP',
      s3ServiceName: 'garage-media',
      headlessServiceName: 'garage-media-headless',
      clusterIp: '10.43.0.10',
      nodePort: null,
      nodeIp: '10.0.0.21',
      internalEndpointUrl: 'http://garage-media.mi-app.svc.cluster.local:3900',
      nodeEndpointUrl: 'http://10.0.0.21:3900',
      endpointUrl: 'http://garage-media.mi-app.svc.cluster.local:3900',
      labeledAgents: ['k3s-agent1'],
      members: [],
      createdAt: '',
    };

    const res = await setClusterExposureType(cluster, 'Closed');
    assert.equal(res.exposureType, 'Closed');
    assert.ok(executed.some((c) => c.includes('delete service garage-media')));
  } finally {
    setKubectlExecutorForTesting(null);
  }
});
