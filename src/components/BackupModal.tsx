import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { BACKUP_PROVIDERS, runLocalBackup } from '../services/backup.js';
import type { GarageClusterInfo, ProgressUpdate } from '../types/k8s.js';
import { formatBytes } from '../utils/validation.js';
import { ProgressView } from './ProgressView.js';

export interface BackupModalProps {
  cluster: GarageClusterInfo;
  onDone: (message: string) => void;
  onCancel: () => void;
}

export const BackupModal: React.FC<BackupModalProps> = ({
  cluster,
  onDone,
  onCancel,
}) => {
  const [cursor, setCursor] = useState(0);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProgressUpdate | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);

  const startLocalBackup = () => {
    setRunning(true);
    setProgress(null);
    setDone(false);
    setError(null);
    setSummary(null);

    runLocalBackup(cluster, {}, (u) => setProgress(u))
      .then((res) => {
        setSummary(
          `Backup listo en ${res.backupDir} (${res.bucketCount} bucket(s), ${res.objectCount} objeto(s), ${formatBytes(res.totalBytes)})`,
        );
        setDone(true);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
  };

  useInput((input, key) => {
    if (running) {
      if ((done || error) && (key.return || key.escape)) {
        if (done && summary) onDone(summary);
        else onCancel();
      }
      return;
    }

    if (key.escape || input === 'q' || input === 'Q') {
      onCancel();
      return;
    }
    if (key.upArrow || input === 'k') {
      setCursor((c) => Math.max(0, c - 1));
    } else if (key.downArrow || input === 'j') {
      setCursor((c) => Math.min(BACKUP_PROVIDERS.length - 1, c + 1));
    } else if (key.return) {
      const provider = BACKUP_PROVIDERS[cursor];
      if (provider?.id === 'local') {
        startLocalBackup();
      }
    }
  });

  if (running) {
    return (
      <ProgressView
        title={`Backup local — Clúster "${cluster.name}"`}
        progress={progress}
        done={done}
        error={error}
        summary={summary}
      />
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
        Backup — Clúster "{cluster.name}" ({cluster.namespace})
      </Text>
      <Text dimColor>
        Selecciona el destino del respaldo (extensible a más destinos en el futuro):
      </Text>

      <Box flexDirection="column" marginTop={1}>
        {BACKUP_PROVIDERS.map((provider, idx) => {
          const selected = idx === cursor;
          return (
            <Box key={provider.id} flexDirection="column" marginBottom={1}>
              <Text color={selected ? 'cyan' : undefined} bold={selected}>
                {selected ? '▸ ' : '  '}
                {provider.label}
              </Text>
              <Text dimColor>    {provider.description}</Text>
            </Box>
          );
        })}
      </Box>

      {cluster.paused ? (
        <Text color="yellow">
          ⚠ El clúster está pausado. Reanúdalo antes de iniciar un backup.
        </Text>
      ) : null}

      <Box marginTop={1}>
        <Text dimColor>(Enter) Iniciar backup · (Esc) Cancelar</Text>
      </Box>
    </Box>
  );
};
