import React, { useEffect, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import { runPreFlight } from '../services/preflight.js';
import type { PreFlightResult, PreFlightStep } from '../types/k8s.js';

export interface PreFlightScreenProps {
  onReady: (result: PreFlightResult) => void;
}

export const PreFlightScreen: React.FC<PreFlightScreenProps> = ({ onReady }) => {
  const { exit } = useApp();
  const [steps, setSteps] = useState<PreFlightStep[]>([]);
  const [running, setRunning] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    setRunning(true);
    setFailed(false);

    runPreFlight((liveSteps) => {
      if (active) setSteps(liveSteps);
    })
      .then((result) => {
        if (!active) return;
        setSteps(result.steps);
        setRunning(false);
        if (result.ok) {
          setTimeout(() => {
            if (active) onReady(result);
          }, 250);
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!active) return;
        setRunning(false);
        setFailed(true);
      });

    return () => {
      active = false;
    };
  }, [attempt, onReady]);

  useInput((input, key) => {
    if (key.escape || input === 'q' || input === 'Q') {
      exit();
      return;
    }
    if (failed && (input === 'r' || input === 'R' || key.return)) {
      setAttempt((n) => n + 1);
    }
  });

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={failed ? 'red' : 'cyan'}
      paddingX={2}
      paddingY={1}
    >
      <Text bold color="cyan">
        k3g — Verificación inicial del entorno (Pre-flight)
      </Text>
      <Text dimColor>
        Validando kubectl, conexión con k3s, agentes Ready y permisos...
      </Text>

      <Box flexDirection="column" marginTop={1}>
        {steps.map((step) => {
          const icon =
            step.status === 'ok'
              ? '✓'
              : step.status === 'warn'
                ? '⚠'
                : step.status === 'error'
                  ? '✗'
                  : step.status === 'running'
                    ? '⟳'
                    : '○';
          const color =
            step.status === 'ok'
              ? 'green'
              : step.status === 'warn'
                ? 'yellow'
                : step.status === 'error'
                  ? 'red'
                  : step.status === 'running'
                    ? 'cyan'
                    : 'gray';

          return (
            <Box key={step.id} flexDirection="column" marginBottom={0}>
              <Text color={color}>
                {icon} {step.label}
                {step.detail ? ` — ${step.detail}` : ''}
              </Text>
              {step.hint ? (
                <Text color="yellow">   ↳ {step.hint}</Text>
              ) : null}
            </Box>
          );
        })}
      </Box>

      <Box marginTop={1}>
        {running ? (
          <Text color="cyan">⟳ Comprobando entorno...</Text>
        ) : failed ? (
          <Text color="yellow">
            No se pudo conectar/validar el clúster. Pulsa (r) para reintentar o (Q/Esc) para salir.
          </Text>
        ) : (
          <Text color="green">✓ Entorno listo. Abriendo panel principal...</Text>
        )}
      </Box>
    </Box>
  );
};
