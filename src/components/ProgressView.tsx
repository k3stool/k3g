import React from 'react';
import { Box, Text } from 'ink';
import type { ProgressUpdate } from '../types/k8s.js';

export interface ProgressViewProps {
  title: string;
  progress: ProgressUpdate | null;
  done: boolean;
  error: string | null;
  summary?: string | null;
}

function renderBar(percent: number, width = 34): string {
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  return `${'█'.repeat(filled)}${'░'.repeat(empty)}`;
}

export const ProgressView: React.FC<ProgressViewProps> = ({
  title,
  progress,
  done,
  error,
  summary,
}) => {
  const percent = error ? (progress?.percent ?? 0) : done ? 100 : (progress?.percent ?? 0);
  const steps = progress?.steps ?? [];

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={error ? 'red' : done ? 'green' : 'cyan'}
      paddingX={2}
      paddingY={1}
    >
      <Text bold color={error ? 'red' : done ? 'green' : 'cyan'}>
        {title}
      </Text>

      <Box marginTop={1}>
        <Text color={error ? 'red' : done ? 'green' : 'cyan'}>
          [{renderBar(percent)}] {String(percent).padStart(3, ' ')}%
        </Text>
      </Box>

      {progress?.message ? (
        <Box marginTop={1}>
          <Text dimColor wrap="truncate-end">
            {progress.message}
          </Text>
        </Box>
      ) : null}

      <Box flexDirection="column" marginTop={1}>
        {steps.map((step, idx) => {
          const icon =
            step.status === 'ok'
              ? '✓'
              : step.status === 'warn'
                ? '⚠'
                : step.status === 'fail'
                  ? '✗'
                  : step.status === 'running'
                    ? '⟳'
                    : '○';
          const color =
            step.status === 'ok'
              ? 'green'
              : step.status === 'warn'
                ? 'yellow'
                : step.status === 'fail'
                  ? 'red'
                  : step.status === 'running'
                    ? 'cyan'
                    : 'gray';
          return (
            <Box key={`${idx}-${step.label}`} flexDirection="column">
              <Text color={color}>
                {icon} {step.label}
              </Text>
              {step.detail ? (
                <Text dimColor>   ↳ {step.detail}</Text>
              ) : null}
            </Box>
          );
        })}
      </Box>

      {error ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="red">
            ✗ Error: {error}
          </Text>
          <Text dimColor>Pulsa Enter o Esc para volver.</Text>
        </Box>
      ) : done ? (
        <Box marginTop={1} flexDirection="column">
          <Text bold color="green">
            ✓ {summary ?? 'Proceso finalizado correctamente.'}
          </Text>
          <Text dimColor>Pulsa Enter o Esc para continuar.</Text>
        </Box>
      ) : (
        <Box marginTop={1}>
          <Text dimColor>Ejecutando pasos en Kubernetes/Garage, espera...</Text>
        </Box>
      )}
    </Box>
  );
};
