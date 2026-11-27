# `k3g` — Estado de la conversación y guía para continuar

> Documento generado el **2026-11-27** para retomar el desarrollo de **`k3g`** (TUI interactiva para administrar clústeres de **Garage S3** en **k3s**) exactamente donde se dejó.

---

## 1. Forma de trabajo acordada con el usuario

- Al proponer planes o siguientes pasos, presentarlos **aquí en el chat, uno a la vez, resumidos y directos**.
- **No avanzar ni mostrar el siguiente paso hasta recibir confirmación explícita**, dejando siempre espacio para discutir y ajustar cada punto.
- **Ergonomía TUI esperada:**
  - En el dashboard principal no hay botones: todas las acciones se ejecutan por **shortcuts de teclado** mostrados en la barra inferior.
  - En selectores de cambios (tipo de exposición, permisos `r`/`w`/`o`, etc.): las flechas o letras solo modifican el borrador local (`* pendiente`); **`Enter` únicamente aplica los cambios** (nunca cambia ni rota la selección).

---

## 2. Contexto del ecosistema (`tsure.io/*`)

`k3g` forma parte del ecosistema personal en `/home/tsure/Proyectos/Laboratorio`:
- `k3access` — único gestor del ciclo de vida de namespaces (`tsure.io/managed=true`, `tsure.io/node-selector`).
- `klared` — túneles `cloudflared` en k3s.
- `kpg` — bases de datos PostgreSQL (CloudNativePG).
- `tacl` — ACLs de Headscale.

### Contrato respetado por `k3g`
- **Stack idéntico al ecosistema:** Node.js 20+ (ESM), TypeScript (`strict`, `NodeNext`), React 19 + Ink 8, wrapper seguro `spawn('kubectl', args, { shell: false })`, alternate screen buffer.
- **Namespaces:** `k3g` **nunca** crea ni elimina namespaces. Permite elegir cualquier namespace `Active` que no sea de sistema (oculta `kube-system`, `kube-public`, `kube-node-lease`, `cnpg-system`, y permite **`default`** como excepción al final de la lista, priorizando los gestionados por `k3access`). Lee en solo-lectura `tsure.io/node-selector` / `scheduler.alpha.kubernetes.io/node-selector` para validar compatibilidad de agentes.
- **Labels propios:**
  - Recursos k8s del clúster: `tsure.io/k3g=true`, `tsure.io/k3g-cluster=<nombre>`, `tsure.io/k3g-id=<id>`.
  - `idLabel` único por clúster (6 chars hex): `tsure.io/k3g-<id>=true` aplicado en los **nodos/agentes** destino y en el **namespace** (omitiendo `default` y sistema) para que `k3access` bloquee borrados/ediciones mientras el clúster exista.
- **Modelo de despliegue de Garage (`dxflrs/garage:v2.1.0`, `db_engine = "lmdb"`):**
  - 1 `StatefulSet` (`replicas: 1`) por réplica/miembro (`garage-<nombre>-0`, `-1`, ...) con sus propios PVCs (`meta` y `data` en `local-path`), su zona (`zona-0`, `zona-1`...) y `nodeAffinity` exigiendo `tsure.io/k3g-<id>` + `kubernetes.io/hostname=<agente>`.
  - `ConfigMap` (`garage-<nombre>-config`) respalda también las anotaciones de metadatos del clúster (RF, pausa, tamaño, región) para sobrevivir incluso cuando el `Service` S3 se elimina en modo `Closed`.
  - `Secret` (`garage-<nombre>-rpc`) aplicado por `stdin` con `rpc_secret` y `admin_token`.
  - `Service` headless (`garage-<nombre>-headless`) en puerto `3901` (RPC) y `Service` S3 estable (`garage-<nombre>`) en puerto `3900` (cuando exposición es `ClusterIP` o `NodePort`).
  - Probes TCP en `:3901` (evitando bloqueo de arranque antes del `layout apply`).
  - Migraciones basadas en `garage-migraciones.md`:
    - **Cambiar de agente (1 réplica o pod por pod en >1 réplica):** Parte 1 (método A) — mismo clúster y `rpc_secret`, desplegar nuevo pod miembro, `node connect`, `layout assign` + `layout remove` + `layout apply`, esperar `worker list` sin resync pendiente y limpiar pod/PVCs/label viejos.
    - **Cambiar réplicas (`replication_factor`):** Parte 2 — nueva generación de Garage con nuevo `rpc_secret` y zonas distintas, recrear buckets, importar keys (`garage key import`) y permisos, copiar y verificar objetos por S3 (cliente SigV4 puro en Node + `kubectl port-forward`, sin requerir `rclone` ni `aws-cli`), redirigir `Service` S3 estable y limpiar generación anterior.

---

## 3. Lo que ya está implementado y probado

Estado de verificación actual: **`npm run typecheck`**, **`npm run build`** y **19/19 tests (`npm test`) en verde**. Probado en vivo por el usuario creando un clúster Garage con NodePort, buckets, claves y permisos.

### Mapa de archivos
- **Base y contrato:**
  - `package.json`, `tsconfig.json`, `.gitignore`
  - `src/types/k8s.ts` — tipos de clústeres, miembros/pods, exposición (`Closed` | `ClusterIP` | `NodePort`), buckets, keys, progreso y pre-flight.
  - `src/utils/validation.ts` — constantes `tsure.io/k3g-*`, validación DNS-1123/buckets/keys/tamaños, filtro de namespaces y elegibilidad de agentes.
- **Servicios:**
  - `src/services/kubectl.ts` — wrapper seguro `spawn` sin shell, `stdin`, timeouts, redacción de secretos y mock para tests.
  - `src/services/nodes.ts` — lectura de nodos/agentes, namespaces de `k3access` y etiquetado/limpieza `tsure.io/k3g-<id>`.
  - `src/services/preflight.ts` — validación inicial (`kubectl`, contexto, conexión k3s, agentes Ready, RBAC y namespaces).
  - `src/services/clipboard.ts` — copia al portapapeles (Wayland/X11/macOS/Windows + OSC52).
  - `src/services/manifests.ts` — generación de Secret, ConfigMap, Services y StatefulSets por réplica con tamaño configurable.
  - `src/services/garageCli.ts` — wrapper `/garage -c /etc/garage.toml` vía `kubectl exec` y parsers (`node id`, `layout`, `status`, `worker list`).
  - `src/services/clusters.ts` — listar clústeres en todos los namespaces, crear (con progreso, rollback, bucket inicial y clave inicial RWO opcional), pausar/reanudar y eliminar con limpieza total.
  - `src/services/access.ts` — CRUD buckets y keys (compatible con formato Garage v2.1.0 incluyendo columna `Created` y encabezados v2), permisos `read`/`write`/`owner`, cambio de exposición (`Closed` / `ClusterIP` / `NodePort`) y exportación de `.env` en `process.cwd()`.
  - `src/services/s3Client.ts` — cliente S3 AWS SigV4 puro en Node.js + `kubectl port-forward` (a `service/` o a `pod/` cuando el clúster está en modo `Closed`).
  - `src/services/reconfigure.ts` — `moveMemberToAgent`, `changeReplicationFactor` y `resizeClusterStorage` con barras de progreso.
  - `src/services/backup.ts` — arquitectura extensible (`BACKUP_PROVIDERS`) con proveedor **Máquina local** (`./backups/<cluster>-<timestamp>/`, `manifest.json` + descarga de todos los objetos S3).
- **Interfaz TUI (React 19 + Ink 8):**
  - `src/index.tsx` (alternate screen buffer, `--check`, `--help`) y `src/App.tsx`
  - `src/components/Header.tsx`, `FooterBar.tsx`, `ProgressView.tsx`, `PreFlightScreen.tsx`
  - `src/components/DashboardScreen.tsx` — tabla en vivo (refresco 5s) con `CLÚSTER`, `NAMESPACE`, `LABEL ID`, `ESTADO`, `RÉPLICAS`, `TAMAÑO`, `EXPOSICIÓN` y shortcuts:
    - `(n)` Nuevo · `(Enter)` Pods/Agentes · `(r)` Reconfigurar · `(a)` Acceso · `(k)` Buckets · `(b)` Backup · `(p)` Pausar/Reanudar · `(l)` Labels · `(x)` Eliminar · `(u)` Refrescar · `(Q/Esc)` Salir
  - `src/components/InspectPodsModal.tsx` — detalle de pods, agentes, zona, IP y URLs.
  - `src/components/LabelsModal.tsx` — panel de agentes y labels resaltando el `LABEL ID` seleccionado (`(s)` alterna labels de sistema).
  - `src/components/CreateClusterModal.tsx` — wizard de 7 pasos: Nombre → Namespace → Réplicas → Agentes → Tamaño (datos + metadata) → Bucket inicial (prellenado por defecto + toggle clave inicial RWO) → Confirmación y barra de carga.
  - `src/components/ReconfigureModal.tsx` — cambiar réplicas/RF (advertencia → selector desplazable → agentes → barra de carga), cambiar agente (1 réplica selección única / >1 réplica lista de pods uno por uno → barra de carga) y cambiar tamaño.
  - `src/components/AccessModal.tsx` — 2 opciones unificadas:
    1. **Claves de acceso y permisos:** lista claves con sus buckets/permisos, `(n)` crear, `(x)` eliminar, `(Enter)` editar permisos por bucket (`r`/`w`/`o` borrador `* pendiente` → `Enter` aplicar).
    2. **Exposición, URL, `.env` y Credenciales:** selector inline `[Closed]` / `[Privado]` / `[NodePort-Local]` + namespace (`←`/`→` elegir, `Enter` aplicar), URL Service (DNS), URL IP del nodo, exportar `.env` (con selector de bucket), credenciales reveladas solo cuando el cursor está encima + copiar con `Enter`, y sección inferior con buckets, claves autorizadas y ejemplo de URL por IP (copiable con `Enter`).
  - `src/components/BucketsModal.tsx` — gestión de buckets (carpetas S3), explicación de URL base compartida, ruta S3 del bucket seleccionado (`(c)` copiar), y `Enter` para editar permisos de claves (`r`/`w`/`o` borrador → `Enter` aplicar, `(n)` crear clave inline).
  - `src/components/BackupModal.tsx` — modal extensible con backup local y barra de carga.
  - `src/components/DeleteClusterModal.tsx` — advertencia → pregunta si hacer backup local previo → confirmación por nombre exacto → borrado + limpieza de PVCs y labels con barra de carga.
- **Pruebas unitarias (`tests/`):**
  - `tests/validation.test.ts`
  - `tests/preflight-and-kubectl.test.ts`
  - `tests/manifests-and-clusters.test.ts`
  - `tests/access-and-s3.test.ts`
  - `tests/reconfigure-and-backup.test.ts`

### Incidencias reales ya resueltas durante pruebas en vivo
1. **Selector de exposición:** corregido para que `←`/`→` elijan entre `[Closed]`, `[Privado]` y `[NodePort-Local]` sin ejecutar nada, y solo `Enter` aplique el cambio.
2. **Error `Bucket not found: 2026-11-27` (Garage v2.1.0):** `garage bucket list` en v2.1.0 imprime la columna `Created` (`YYYY-MM-DD`) antes de `Global aliases`. Se corrigió `parseBucketList`, `parseBucketInfo`, `parseKeyInfo` y el lookup de `listBuckets`.
3. **Permisos en borrador:** unificado en `BucketsModal` y `AccessModal` para que `r`/`w`/`o` marquen `* pendiente` y solo `Enter` aplique los cambios.
4. **Menú Acceso simplificado:** se fusionaron las opciones de claves y permisos en una sola vista intuitiva y se añadió el resumen inferior de buckets + claves + ejemplo de URL por IP en Exposición.

---

## 4. Comandos útiles

```bash
cd /home/tsure/Proyectos/Laboratorio/k3g

npm start                  # Ejecutar TUI compilada (dist/index.js)
npm run dev                # Ejecutar TUI desde código fuente con tsx
node dist/index.js --check # Validar pre-flight y listar clústeres sin abrir TUI
npm run typecheck          # Verificación TypeScript
npm run build              # Compilar a dist/
npm test                   # Ejecutar las 19 pruebas unitarias
```

---

## 5. Pendientes / Siguientes pasos sugeridos para continuar

1. **Pruebas en vivo pendientes en el clúster k3s:**
   - Subir/listar/descargar objetos reales al bucket usando el `.env` exportado (NodePort y Privado).
   - Probar **Pausar / Reanudar (`p`)**.
   - Probar **Reconfigurar (`r`)**: cambiar de agente (1 réplica y >1 réplica pod por pod), cambiar réplicas/RF (ej. 1 → 2) con objetos dentro y cambiar tamaño.
   - Probar **Backup local (`b`)** con archivos reales en los buckets.
   - Probar **Eliminar (`x`)** con la opción de backup previo y verificar limpieza total de PVCs y labels en `k3access` y `kubectl get nodes --show-labels`.
2. **Documentación y distribución (Paso 8 pendiente de confirmación):**
   - Crear `README.md` (guía de uso, shortcuts, arquitectura, contrato `tsure.io/*`).
   - Agregar `scripts/build-sea.mjs` para binarios autónomos Linux x64 / Windows x64 e instaladores `install.sh` / `install.ps1` (siguiendo el mismo patrón de `k3access`, `klared` y `kpg`).
3. **Mejoras futuras opcionales:**
   - Añadir nuevos proveedores en `BACKUP_PROVIDERS` (`src/services/backup.ts`), p. ej. restauración de backup local o respaldo a otro S3/SSH.
   - Auditoría de labels huérfanos `tsure.io/k3g-*` (similar a `klared`).
