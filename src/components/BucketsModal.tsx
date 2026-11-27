import React, { useCallback, useEffect, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  createBucket,
  createKey,
  deleteBucket,
  forceDeleteBucket,
  listBuckets,
  listKeys,
  updateBucketKeyPermissions,
} from '../services/access.js';
import { copyToClipboard } from '../services/clipboard.js';
import type {
  GarageBucketInfo,
  GarageClusterInfo,
  GarageKeyInfo,
} from '../types/k8s.js';
import {
  formatBytes,
  validateBucketName,
  validateKeyName,
} from '../utils/validation.js';

export interface BucketsModalProps {
  cluster: GarageClusterInfo;
  onClose: () => void;
}

function pad(text: string, width: number): string {
  return text.length >= width
    ? `${text.slice(0, Math.max(0, width - 1))}…`
    : text.padEnd(width, ' ');
}

export const BucketsModal: React.FC<BucketsModalProps> = ({
  cluster,
  onClose,
}) => {
  const [buckets, setBuckets] = useState<GarageBucketInfo[]>([]);
  const [keys, setKeys] = useState<GarageKeyInfo[]>([]);
  const [cursor, setCursor] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [creatingBucket, setCreatingBucket] = useState(false);
  const [newBucketName, setNewBucketName] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<GarageBucketInfo | null>(
    null,
  );
  const [deleteMode, setDeleteMode] = useState<
    'empty-confirm' | 'nonempty-choice' | 'force-type-name'
  >('empty-confirm');
  const [nonEmptyChoice, setNonEmptyChoice] = useState<0 | 1>(0); // 0 = Cancelar, 1 = Forzar borrado
  const [forceConfirmInput, setForceConfirmInput] = useState('');

  // Inline key permissions view for the selected bucket (Enter on a bucket)
  const [managingPermsFor, setManagingPermsFor] = useState<string | null>(null);
  const [permKeyCursor, setPermKeyCursor] = useState(0);
  const [draftPerms, setDraftPerms] = useState<
    Record<string, { read: boolean; write: boolean; owner: boolean }>
  >({});
  const [creatingKeyInline, setCreatingKeyInline] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');

  const [feedback, setFeedback] = useState<{
    type: 'info' | 'success' | 'error';
    text: string;
  } | null>(null);

  const load = useCallback(async () => {
    if (cluster.paused) {
      setLoading(false);
      setFeedback({
        type: 'error',
        text: 'El clúster está pausado. Reanúdalo primero con (p) para ver o administrar buckets.',
      });
      return;
    }
    setLoading(true);
    try {
      const [bucketList, keyList] = await Promise.all([
        listBuckets(cluster),
        listKeys(cluster, { includeSecrets: false }),
      ]);
      setBuckets(bucketList);
      setKeys(keyList);
      setCursor((c) =>
        bucketList.length === 0 ? 0 : Math.min(c, bucketList.length - 1),
      );
      setPermKeyCursor((c) =>
        keyList.length === 0 ? 0 : Math.min(c, keyList.length - 1),
      );
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setLoading(false);
    }
  }, [cluster]);

  useEffect(() => {
    void load();
  }, [load]);

  const selectedBucket = buckets[cursor] ?? null;
  const activePermsBucket = managingPermsFor
    ? (buckets.find((b) => b.id === managingPermsFor) ?? null)
    : null;

  const baseUrl = cluster.endpointUrl || cluster.nodeEndpointUrl || null;
  const selectedAlias =
    selectedBucket?.globalAliases[0] ?? selectedBucket?.id.slice(0, 14) ?? '';
  const selectedBucketPathUrl =
    baseUrl && selectedAlias ? `${baseUrl}/${selectedAlias}` : null;

  const getSavedPermForKey = (
    bucket: GarageBucketInfo,
    keyId: string,
  ): { read: boolean; write: boolean; owner: boolean } => {
    const existing = bucket.keys.find((k) => k.keyId === keyId);
    return {
      read: existing?.read ?? false,
      write: existing?.write ?? false,
      owner: existing?.owner ?? false,
    };
  };

  const getEffectivePermForKey = (
    bucket: GarageBucketInfo,
    keyId: string,
  ): { read: boolean; write: boolean; owner: boolean } => {
    return draftPerms[keyId] ?? getSavedPermForKey(bucket, keyId);
  };

  const hasPermChanges = (bucket: GarageBucketInfo): boolean => {
    return Object.entries(draftPerms).some(([keyId, draft]) => {
      const saved = getSavedPermForKey(bucket, keyId);
      return (
        draft.read !== saved.read ||
        draft.write !== saved.write ||
        draft.owner !== saved.owner
      );
    });
  };

  const toggleDraftPerm = (
    bucket: GarageBucketInfo,
    keyId: string,
    field: 'read' | 'write' | 'owner',
  ) => {
    const current = getEffectivePermForKey(bucket, keyId);
    const next = { ...current, [field]: !current[field] };
    setDraftPerms((prev) => ({ ...prev, [keyId]: next }));
    setFeedback(null);
  };

  const applyAllDraftPerms = async (bucket: GarageBucketInfo) => {
    const changed = Object.entries(draftPerms).filter(([keyId, draft]) => {
      const saved = getSavedPermForKey(bucket, keyId);
      return (
        draft.read !== saved.read ||
        draft.write !== saved.write ||
        draft.owner !== saved.owner
      );
    });

    if (changed.length === 0) {
      setFeedback({
        type: 'info',
        text: 'No hay cambios pendientes por aplicar. Usa (r), (w) o (o) para modificar permisos.',
      });
      return;
    }

    setBusy(true);
    setFeedback({
      type: 'info',
      text: `Aplicando permisos en "${bucket.globalAliases[0] ?? bucket.id}"...`,
    });
    try {
      const bucketTarget = bucket.globalAliases[0] ?? bucket.id;
      for (const [keyId, next] of changed) {
        await updateBucketKeyPermissions(cluster, {
          bucketNameOrId: bucketTarget,
          keyId,
          ...next,
        });
      }
      setDraftPerms({});
      await load();
      setFeedback({
        type: 'success',
        text: `Permisos aplicados (${changed.length} clave(s) actualizada(s) en "${bucketTarget}").`,
      });
    } catch (err) {
      setFeedback({
        type: 'error',
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  useInput((input, key) => {
    if (busy) return;

    // Inline permissions manager for a specific bucket
    if (managingPermsFor && activePermsBucket) {
      if (creatingKeyInline) {
        if (key.escape) {
          setCreatingKeyInline(false);
          setNewKeyName('');
          return;
        }
        if (key.return) {
          const check = validateKeyName(newKeyName);
          if (!check.valid) {
            setFeedback({ type: 'error', text: check.error ?? 'Nombre inválido.' });
            return;
          }
          setBusy(true);
          createKey(cluster, newKeyName.trim())
            .then(async (created) => {
              const bucketTarget =
                activePermsBucket.globalAliases[0] ?? activePermsBucket.id;
              await updateBucketKeyPermissions(cluster, {
                bucketNameOrId: bucketTarget,
                keyId: created.id,
                read: true,
                write: true,
                owner: true,
              });
              setCreatingKeyInline(false);
              setNewKeyName('');
              await load();
              setFeedback({
                type: 'success',
                text: `Clave "${created.name}" creada con permisos RWO en "${bucketTarget}".`,
              });
            })
            .catch((err) => {
              setFeedback({
                type: 'error',
                text: err instanceof Error ? err.message : String(err),
              });
            })
            .finally(() => setBusy(false));
          return;
        }
        if (key.backspace || key.delete) {
          setNewKeyName((prev) => prev.slice(0, -1));
          return;
        }
        if (input && !key.ctrl && !key.meta && input.length === 1) {
          setNewKeyName((prev) => prev + input);
        }
        return;
      }

      if (key.escape) {
        setManagingPermsFor(null);
        setDraftPerms({});
        setFeedback(null);
        return;
      }
      if (key.upArrow || input === 'k') {
        setPermKeyCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow || input === 'j') {
        setPermKeyCursor((c) => Math.min(Math.max(0, keys.length - 1), c + 1));
        return;
      }
      if (input.toLowerCase() === 'n') {
        setCreatingKeyInline(true);
        setNewKeyName('');
        setFeedback(null);
        return;
      }
      if (key.return) {
        void applyAllDraftPerms(activePermsBucket);
        return;
      }

      const activeKey = keys[permKeyCursor];
      if (!activeKey) return;
      const lower = input.toLowerCase();

      if (lower === 'r') {
        toggleDraftPerm(activePermsBucket, activeKey.id, 'read');
      } else if (lower === 'w') {
        toggleDraftPerm(activePermsBucket, activeKey.id, 'write');
      } else if (lower === 'o') {
        toggleDraftPerm(activePermsBucket, activeKey.id, 'owner');
      }
      return;
    }

    if (creatingBucket) {
      if (key.escape) {
        setCreatingBucket(false);
        setNewBucketName('');
        return;
      }
      if (key.return) {
        const check = validateBucketName(newBucketName);
        if (!check.valid) {
          setFeedback({ type: 'error', text: check.error ?? 'Nombre inválido.' });
          return;
        }
        setBusy(true);
        createBucket(cluster, newBucketName.trim())
          .then(async () => {
            const createdName = newBucketName.trim();
            setCreatingBucket(false);
            setNewBucketName('');
            await load();
            setFeedback({
              type: 'success',
              text: `Bucket "${createdName}" creado. Pulsa Enter sobre él para asignar claves.`,
            });
          })
          .catch((err) => {
            setFeedback({
              type: 'error',
              text: err instanceof Error ? err.message : String(err),
            });
          })
          .finally(() => setBusy(false));
        return;
      }
      if (key.backspace || key.delete) {
        setNewBucketName((prev) => prev.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta && input.length === 1) {
        setNewBucketName((prev) => prev + input.toLowerCase());
      }
      return;
    }

    if (confirmDelete) {
      const target = confirmDelete;
      const label = target.globalAliases[0] ?? target.id;

      if (deleteMode === 'empty-confirm') {
        if (key.escape || input.toLowerCase() === 'n') {
          setConfirmDelete(null);
          return;
        }
        if (input.toLowerCase() === 'f') {
          setDeleteMode('force-type-name');
          setForceConfirmInput('');
          setFeedback(null);
          return;
        }
        if (
          key.return ||
          input.toLowerCase() === 's' ||
          input.toLowerCase() === 'y'
        ) {
          setBusy(true);
          setFeedback({
            type: 'info',
            text: `Eliminando bucket "${label}"...`,
          });
          deleteBucket(cluster, label)
            .then(async () => {
              setConfirmDelete(null);
              await load();
              setFeedback({
                type: 'success',
                text: `Bucket "${label}" eliminado.`,
              });
            })
            .catch((err) => {
              const msg = err instanceof Error ? err.message : String(err);
              if (/not empty|non-empty|objects|uploads|vac[ií]o/i.test(msg)) {
                setDeleteMode('nonempty-choice');
                setNonEmptyChoice(0);
                setFeedback({
                  type: 'error',
                  text: `El bucket "${label}" tiene contenido. Puedes elegir forzar el vaciado y borrado abajo.`,
                });
              } else {
                setConfirmDelete(null);
                setFeedback({ type: 'error', text: msg });
              }
            })
            .finally(() => setBusy(false));
        }
        return;
      }

      if (deleteMode === 'nonempty-choice') {
        if (key.escape) {
          setConfirmDelete(null);
          setFeedback(null);
          return;
        }
        if (key.upArrow || input === 'k') {
          setNonEmptyChoice(0);
          return;
        }
        if (key.downArrow || input === 'j') {
          setNonEmptyChoice(1);
          return;
        }
        if (key.return) {
          if (nonEmptyChoice === 0) {
            setConfirmDelete(null);
            setFeedback(null);
          } else {
            setDeleteMode('force-type-name');
            setForceConfirmInput('');
            setFeedback(null);
          }
        }
        return;
      }

      if (deleteMode === 'force-type-name') {
        if (key.escape) {
          setConfirmDelete(null);
          setForceConfirmInput('');
          setFeedback(null);
          return;
        }
        if (key.return) {
          if (forceConfirmInput.trim() !== label) {
            setFeedback({
              type: 'error',
              text: `El nombre no coincide. Escribe exactamente "${label}" para confirmar el borrado forzado.`,
            });
            return;
          }
          setConfirmDelete(null);
          setForceConfirmInput('');
          setBusy(true);
          forceDeleteBucket(cluster, target, (statusMsg) => {
            setFeedback({ type: 'info', text: statusMsg });
          })
            .then(async (res) => {
              await load();
              const extra =
                res.deletedObjects > 0 || res.abortedUploads > 0
                  ? ` (${res.deletedObjects} archivo(s) borrado(s)${res.abortedUploads > 0 ? `, ${res.abortedUploads} subida(s) abortada(s)` : ''})`
                  : '';
              setFeedback({
                type: 'success',
                text: `Bucket "${label}" vaciado y eliminado${extra}.`,
              });
            })
            .catch((err) => {
              setFeedback({
                type: 'error',
                text: err instanceof Error ? err.message : String(err),
              });
            })
            .finally(() => setBusy(false));
          return;
        }
        if (key.backspace || key.delete) {
          setForceConfirmInput((prev) => prev.slice(0, -1));
          return;
        }
        if (input && !key.ctrl && !key.meta && input.length === 1) {
          setForceConfirmInput((prev) => prev + input);
        }
        return;
      }
    }

    if (key.escape || input === 'q' || input === 'Q') {
      onClose();
      return;
    }
    if (key.upArrow || input === 'k') {
      setCursor((c) => Math.max(0, c - 1));
    } else if (key.downArrow || input === 'j') {
      setCursor((c) => Math.min(Math.max(0, buckets.length - 1), c + 1));
    } else if (key.return && selectedBucket && !cluster.paused) {
      setManagingPermsFor(selectedBucket.id);
      setDraftPerms({});
      setPermKeyCursor(0);
      setFeedback(null);
    } else if (input.toLowerCase() === 'c' && selectedBucketPathUrl) {
      void copyToClipboard(selectedBucketPathUrl).then((res) => {
        setFeedback(
          res.ok
            ? {
                type: 'success',
                text: `Ruta del bucket copiada: ${selectedBucketPathUrl}`,
              }
            : { type: 'error', text: res.error ?? 'No se pudo copiar.' },
        );
      });
    } else if (input.toLowerCase() === 'n' && !cluster.paused) {
      setCreatingBucket(true);
      setNewBucketName('');
      setFeedback(null);
    } else if (input.toLowerCase() === 'x' && !cluster.paused) {
      if (selectedBucket) {
        const hasContent =
          selectedBucket.objects > 0 || selectedBucket.unfinishedUploads > 0;
        setConfirmDelete(selectedBucket);
        setDeleteMode(hasContent ? 'nonempty-choice' : 'empty-confirm');
        setNonEmptyChoice(0);
        setForceConfirmInput('');
        setFeedback(null);
      }
    } else if (input.toLowerCase() === 'u') {
      void load();
    }
  });

  if (managingPermsFor && activePermsBucket) {
    const alias = activePermsBucket.globalAliases[0] ?? activePermsBucket.id;
    const pendingChanges = hasPermChanges(activePermsBucket);
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={pendingChanges ? 'yellow' : 'cyan'}
        paddingX={2}
        paddingY={1}
      >
        <Text bold color="cyan">
          Permisos de acceso — Bucket "{alias}"
        </Text>
        <Text dimColor>
          Marca permisos con (r) Leer, (w) Escribir, (o) Dueño y pulsa Enter para aplicar.
        </Text>

        <Box flexDirection="column" marginTop={1}>
          {keys.length === 0 ? (
            <Text color="yellow">
              No hay claves creadas en este clúster. Pulsa (n) para crear una con permisos RWO ahora mismo.
            </Text>
          ) : (
            keys.map((k, idx) => {
              const selected = idx === permKeyCursor;
              const p = getEffectivePermForKey(activePermsBucket, k.id);
              const saved = getSavedPermForKey(activePermsBucket, k.id);
              const dirty =
                p.read !== saved.read ||
                p.write !== saved.write ||
                p.owner !== saved.owner;
              return (
                <Text
                  key={k.id}
                  color={selected ? 'cyan' : undefined}
                  bold={selected}
                >
                  {selected ? '▸ ' : '  '}
                  {pad(k.name, 22)}{' '}
                  <Text color={p.read ? 'green' : 'gray'}>
                    [{p.read ? 'R' : '·'} Leer]
                  </Text>{' '}
                  <Text color={p.write ? 'green' : 'gray'}>
                    [{p.write ? 'W' : '·'} Escribir]
                  </Text>{' '}
                  <Text color={p.owner ? 'yellow' : 'gray'}>
                    [{p.owner ? 'O' : '·'} Dueño]
                  </Text>
                  {dirty ? <Text color="yellow">  * pendiente</Text> : null}
                </Text>
              );
            })
          )}
        </Box>

        {pendingChanges ? (
          <Box marginTop={1}>
            <Text color="yellow" bold>
              Cambios pendientes → pulsa Enter para aplicar (o Esc para descartar).
            </Text>
          </Box>
        ) : null}

        {creatingKeyInline ? (
          <Box marginTop={1}>
            <Text>Nombre de la nueva clave (se creará con RWO): </Text>
            <Text bold color="yellow">
              {newKeyName}
              <Text inverse> </Text>
            </Text>
          </Box>
        ) : null}

        {feedback ? (
          <Box marginTop={1}>
            <Text
              color={
                feedback.type === 'error'
                  ? 'red'
                  : feedback.type === 'success'
                    ? 'green'
                    : 'cyan'
              }
            >
              {feedback.type === 'error'
                ? '✗ '
                : feedback.type === 'success'
                  ? '✓ '
                  : 'ℹ '}
              {feedback.text}
            </Text>
          </Box>
        ) : null}

        <Box marginTop={1}>
          <Text dimColor>
            (r) Leer · (w) Escribir · (o) Dueño · (Enter) Aplicar cambios · (n) Nueva clave · (Esc) Volver
          </Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="cyan"
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        Buckets (Carpetas S3) — Clúster "{cluster.name}" ({cluster.namespace})
      </Text>
      <Text dimColor>
        Cada bucket es una carpeta raíz. Todos comparten la misma URL base:{' '}
        <Text color={baseUrl ? 'green' : 'gray'}>
          {baseUrl ? `${baseUrl}/<bucket>/<archivo>` : 'Sin acceso fijo (modo Closed — actívalo en (a) Acceso)'}
        </Text>
      </Text>

      <Box flexDirection="column" marginTop={1}>
        <Text bold dimColor>
          {'  '}
          {pad('BUCKET (CARPETA)', 24)}
          {pad('ARCHIVOS', 10)}
          {pad('ESPACIO', 12)}
          {pad('CLAVES CON ACCESO', 30)}
        </Text>
        <Text dimColor>{'─'.repeat(78)}</Text>

        {loading ? (
          <Text color="yellow">⟳ Consultando buckets en Garage...</Text>
        ) : buckets.length === 0 ? (
          <Text dimColor>
            No hay buckets creados todavía. Pulsa (n) para crear tu primera carpeta.
          </Text>
        ) : (
          buckets.map((b, idx) => {
            const selected = idx === cursor;
            const alias = b.globalAliases[0] ?? b.id.slice(0, 14);
            const keysSummary =
              b.keys.length > 0
                ? b.keys
                    .map((k) => {
                      const displayName =
                        keys.find((item) => item.id === k.keyId)?.name ??
                        k.keyName;
                      return `${displayName}(${k.read ? 'R' : ''}${k.write ? 'W' : ''}${k.owner ? 'O' : ''})`;
                    })
                    .join(', ')
                : 'Sin claves (pulsa Enter)';

            return (
              <Box key={b.id}>
                <Text color={selected ? 'cyan' : undefined} bold={selected}>
                  {selected ? '▸ ' : '  '}
                  {pad(alias, 24)}
                </Text>
                <Text>{pad(String(b.objects), 10)}</Text>
                <Text color="green">{pad(formatBytes(b.bytes), 12)}</Text>
                <Text color={b.keys.length === 0 ? 'yellow' : undefined} dimColor={!selected && b.keys.length > 0}>
                  {pad(keysSummary, 30)}
                </Text>
              </Box>
            );
          })
        )}
      </Box>

      {selectedBucket && !creatingBucket && !confirmDelete ? (
        <Box
          flexDirection="column"
          borderStyle="single"
          borderColor="gray"
          paddingX={1}
          marginTop={1}
        >
          <Text>
            <Text dimColor>Bucket seleccionado: </Text>
            <Text bold color="cyan">{selectedAlias}</Text>
            <Text dimColor>  │  Ruta S3: </Text>
            <Text color={selectedBucketPathUrl ? 'green' : 'gray'}>
              {selectedBucketPathUrl ?? 'Sin acceso fijo (Closed)'}
            </Text>
          </Text>
          <Text dimColor>
            Pulsa Enter para gestionar qué claves pueden leer/escribir aquí
            {selectedBucketPathUrl ? ' · (c) copiar ruta' : ''}.
          </Text>
        </Box>
      ) : null}

      {creatingBucket ? (
        <Box marginTop={1} flexDirection="column">
          <Text>
            Nombre del nuevo bucket:{' '}
            <Text bold color="yellow">
              {newBucketName}
              <Text inverse> </Text>
            </Text>
          </Text>
          <Text dimColor>
            Minúsculas, números, guiones o puntos (3-63 chars). Enter crear · Esc cancelar.
          </Text>
        </Box>
      ) : null}

      {confirmDelete ? (
        <Box
          flexDirection="column"
          borderStyle="round"
          borderColor={deleteMode === 'empty-confirm' ? 'yellow' : 'red'}
          paddingX={1}
          marginTop={1}
        >
          {deleteMode === 'empty-confirm' ? (
            <>
              <Text color="yellow" bold>
                ¿Eliminar el bucket "{confirmDelete.globalAliases[0] ?? confirmDelete.id}"?
              </Text>
              <Text dimColor>
                (Enter/s) Eliminar si está vacío · (f) Forzar vaciado y borrado · (Esc/n) Cancelar
              </Text>
            </>
          ) : deleteMode === 'nonempty-choice' ? (
            <>
              <Text color="red" bold>
                ⚠ ADVERTENCIA: El bucket "{confirmDelete.globalAliases[0] ?? confirmDelete.id}" contiene archivos
              </Text>
              <Text color="yellow">
                Tiene {confirmDelete.objects} archivo(s) ({formatBytes(confirmDelete.bytes)})
                {confirmDelete.unfinishedUploads > 0
                  ? ` y ${confirmDelete.unfinishedUploads} subida(s) incompleta(s)`
                  : ''}
                . Si fuerzas el borrado, TODOS los archivos se eliminarán permanentemente.
              </Text>
              <Box flexDirection="column" marginTop={1}>
                <Text
                  color={nonEmptyChoice === 0 ? 'cyan' : undefined}
                  bold={nonEmptyChoice === 0}
                >
                  {nonEmptyChoice === 0 ? '▸ ' : '  '}
                  Cancelar (conservar bucket y archivos)
                </Text>
                <Text
                  color={nonEmptyChoice === 1 ? 'red' : undefined}
                  bold={nonEmptyChoice === 1}
                >
                  {nonEmptyChoice === 1 ? '▸ ' : '  '}
                  Vaciar todo el contenido y eliminar bucket (IRREVERSIBLE)
                </Text>
              </Box>
              <Text dimColor>
                (↑/↓) Elegir opción · (Enter) Continuar · (Esc) Cancelar
              </Text>
            </>
          ) : (
            <>
              <Text color="red" bold>
                ⚠ BORRADO FORZADO IRREVERSIBLE — Bucket "{confirmDelete.globalAliases[0] ?? confirmDelete.id}"
              </Text>
              <Text color="yellow">
                Se eliminarán todos los archivos dentro del bucket antes de borrarlo.
              </Text>
              <Box marginTop={1}>
                <Text>
                  Escribe{' '}
                  <Text bold color="red">
                    {confirmDelete.globalAliases[0] ?? confirmDelete.id}
                  </Text>{' '}
                  para confirmar:{' '}
                </Text>
                <Text bold color="yellow">
                  {forceConfirmInput}
                  <Text inverse> </Text>
                </Text>
              </Box>
              <Text dimColor>(Enter) Confirmar vaciado y borrado · (Esc) Cancelar</Text>
            </>
          )}
        </Box>
      ) : null}

      {feedback ? (
        <Box marginTop={1}>
          <Text
            color={
              feedback.type === 'error'
                ? 'red'
                : feedback.type === 'success'
                  ? 'green'
                  : 'cyan'
            }
          >
            {feedback.type === 'error'
              ? '✗ '
              : feedback.type === 'success'
                ? '✓ '
                : 'ℹ '}
            {feedback.text}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>
          (Enter) Permisos de claves · (n) Nuevo bucket · (c) Copiar ruta · (x) Eliminar · (u) Refrescar · (Esc/Q) Volver
        </Text>
      </Box>
    </Box>
  );
};
