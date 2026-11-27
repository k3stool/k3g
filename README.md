<div align="center">

<img src="images/logo.jpeg" alt="Logo de k3g" width="220" />

# `k3g` — Gestor TUI de Clústeres Garage S3 para k3s (`tsure.io/*`)

![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)
![Ink](https://img.shields.io/badge/TUI-React%2019%20%2B%20Ink%208-61DAFB?logo=react&logoColor=black)
![Kubernetes](https://img.shields.io/badge/Kubernetes-k3s%20%2F%20kubectl-326CE5?logo=kubernetes&logoColor=white)
![Garage](https://img.shields.io/badge/Garage%20S3-v2.1.0-F97316)

</div>

Herramienta interactiva de terminal (**TUI**) para desplegar y administrar clústeres de almacenamiento de objetos compatible con **S3** basados en **[Garage](https://garagehq.deuxfleurs.fr/) (`v2.1.0`, motor `lmdb`)** sobre **k3s**, con afinidad estricta por agente, almacenamiento local (`local-path`), migraciones sin pérdida de datos y total compatibilidad con el ecosistema **`tsure.io/*`** (**`k3access`**, **`klared`**, **`kpg`** y **`tacl`**).

Depende únicamente de `kubectl` en tu equipo local (sin operadores, sin CRDs y sin requerir `rclone` ni `aws-cli` para backups o migraciones gracias a su cliente S3 AWS SigV4 integrado).

![Dashboard principal de k3g](images/dashboard.png)

---

## Características principales

- **Validación Pre-Flight y modo `--check`:** comprueba `kubectl`, contexto activo, conectividad con el clúster k3s, agentes worker `Ready`, permisos RBAC (`StatefulSets`, `Services`, `ConfigMaps`, `Secrets`, `PVCs`, `pods/exec`, `pods/portforward` y `patch` en `Nodes` y `Namespaces`) y namespaces elegibles.
- **Despliegue guiado con rollback automático (`n`):** crea 1 `StatefulSet` por réplica/miembro (cada uno con sus propios PVCs `data` y `meta` en `local-path`, su zona dedicada `zona-0`, `zona-1`... y `nodeAffinity` exigiendo `tsure.io/k3g-<id>` + `hostname`), `Secret` aplicado por `stdin`, `ConfigMap`, `Service` headless RPC (`:3901`) y `Service` S3 estable (`:3900`). Permite crear el bucket inicial y su clave RWO en el mismo flujo.
- **Compatibilidad nativa con `k3access` (`tsure.io/*`):**
  - Nunca crea ni elimina namespaces; oculta los de sistema y prioriza los gestionados por `k3access` (permitiendo `default` al final).
  - Lee en solo lectura `tsure.io/node-selector` / `scheduler.alpha.kubernetes.io/node-selector` para validar agentes compatibles.
  - Aplica el label único `tsure.io/k3g-<id>=true` en los agentes destino y en el namespace para bloquear borrados o ediciones accidentales en `k3access` mientras el clúster exista.
- **Reconfiguración y migraciones supervisadas (`r`):**
  - **Cambiar de agente** *(1 réplica o pod por pod en >1 réplica)*: mantiene el mismo clúster y `rpc_secret`, levanta el nuevo miembro, conecta nodos, reasigna y aplica el *layout*, espera a que Garage termine de sincronizar (`worker list`) y limpia el pod, PVCs y label anteriores.
  - **Cambiar réplicas / Factor de replicación (RF):** despliega una nueva generación con nuevo `rpc_secret` y zonas independientes, recrea buckets, importa las mismas claves (`garage key import`) con sus permisos, copia y verifica todos los objetos vía S3 (SigV4 puro + `kubectl port-forward`), redirige el `Service` S3 estable y limpia la generación anterior.
  - **Cambiar capacidad de almacenamiento:** actualiza la capacidad declarada en el *layout* de Garage y las anotaciones del clúster.
- **Gestión completa de Acceso (`a`) y Buckets (`k`):**
  - **Claves de acceso y permisos:** crea/elimina keys y configura permisos `R`/`W`/`O` por bucket en modo borrador (`* pendiente` → `Enter` para aplicar).
  - **Exposición flexible:** cambia en caliente entre **`Closed`** (sin acceso fijo), **`Privado`** (`ClusterIP` interno DNS) y **`NodePort-Local`** (acceso por IP del nodo), con exportación de `.env` en el directorio actual.
  - **Datos de conexión por bucket:** desde **Acceso → Exposición → Credenciales**, selecciona cualquier bucket para abrir un modal en lista con todos los datos listos para copiar (`Endpoint IP`, `Endpoint DNS`, `Bucket`, `Región`, `Force Path Style`, `Access Key ID`, `Secret Access Key` enmascarado hasta enfocar y `Exportar .env`), con selector de clave (`←`/`→`) cuando un bucket tiene múltiples claves autorizadas.
  - **Borrado seguro y forzado de buckets:** si un bucket contiene archivos o subidas multiparte incompletas, muestra advertencia explícita y permite vaciar todo el contenido vía S3 antes de eliminarlo confirmando el nombre exacto.
- **Pausa / Reanudación (`p`) y Backup local (`b`):**
  - Escala los `StatefulSets` a `0` conservando PVCs, datos, configuración y labels.
  - Descarga `manifest.json` (buckets, claves y permisos) y todos los objetos S3 a `./backups/<cluster>-<timestamp>/` usando arquitectura extensible de proveedores (`BACKUP_PROVIDERS`), incluso con el clúster en modo `Closed`.
- **Seguridad estricta:** todas las llamadas pasan por `child_process.spawn('kubectl', args, { shell: false })`. Los secretos (`rpc_secret`, `admin_token`, `secretKey`) se pasan por `stdin` y se redactan en errores/logs.

---

## Recorrido visual

### 1. Validación inicial (Pre-Flight)
Verifica `kubectl`, contexto activo, versión de k3s, agentes worker `Ready`, permisos RBAC y namespaces disponibles antes de habilitar el dashboard.

![Pantalla de validación Pre-Flight](images/preflight.png)

### 2. Dashboard principal en vivo
Actualiza automáticamente cada 5 segundos la lista de clústeres Garage gestionados (`tsure.io/k3g=true`) con su namespace, `LABEL ID`, estado (`Healthy`, `Degraded`, `Pending`, `Paused`), réplicas/RF, tamaño y modo de exposición. La barra inferior de shortcuts se muestra únicamente en el dashboard principal.

![Dashboard principal de clústeres Garage](images/dashboard.png)

### 3. Creación guiada de clúster (`n`)
Asistente de 7 pasos: Nombre (DNS-1123) → Namespace → Réplicas (RF) → Agentes compatibles → Tamaño (`data` y `meta`) → Bucket inicial y clave RWO opcional → Confirmación y barra de progreso con rollback automático si algo falla.

![Asistente de creación de clúster Garage](images/create-cluster.png)

### 4. Inspección de pods y agentes (`Enter`)
Muestra cada miembro del clúster, el pod, el agente asignado, la zona (`zona-0`, `zona-1`...), la IP del pod, su estado y las URLs DNS / IP disponibles.

![Inspección detallada de pods y agentes](images/inspect-pods.png)

### 5. Reconfiguración y migraciones (`r`)
Permite cambiar el número de réplicas/RF (con migración automática de buckets, claves y objetos), mover pods entre agentes (individualmente o pod por pod en clústeres replicados) o ajustar el tamaño de almacenamiento, mostrando el progreso en tiempo real.

![Modal de reconfiguración y migraciones](images/reconfigure.png)

### 6. Acceso — Claves y permisos (`a`)
Vista unificada para crear y eliminar claves de acceso y editar qué buckets puede leer (`R`), escribir (`W`) o administrar (`O`) cada clave usando borrador local (`* pendiente` + `Enter` para aplicar).

![Gestión de claves de acceso y permisos por bucket](images/access-keys.png)

### 7. Acceso — Exposición, URLs y Credenciales por bucket (`a`)
Permite elegir entre `[Closed]`, `[Privado]` y `[NodePort-Local]` (con `←`/`→` y `Enter` para aplicar), copiar la URL DNS interna o la URL por IP del nodo, exportar `.env` y seleccionar cualquier bucket en la sección **Credenciales**.

![Panel de exposición, URLs y listado de buckets en Credenciales](images/access-exposure.png)

Al pulsar `Enter` sobre un bucket, se abre el modal de **Datos de conexión** en modo lista con todos los valores necesarios para conectar desde otra app (SDK S3, Rclone, `stu`, MinIO client, boto3), con selector de clave si el bucket tiene más de una autorizada y copia rápida con `Enter`.

![Modal de datos de conexión de un bucket](images/access-bucket-connect.png)

### 8. Gestión de Buckets (`k`)
Lista todas las carpetas S3 del clúster con cantidad de archivos, espacio ocupado y claves autorizadas. Permite crear buckets, copiar su ruta S3 (`c`), gestionar permisos con `Enter` y eliminar buckets vacíos o forzar el vaciado y borrado de buckets con archivos previa advertencia y confirmación por nombre exacto.

![Panel de gestión de buckets](images/buckets.png)

### 9. Backup local (`b`)
Descarga a tu máquina local (`./backups/<cluster>-<timestamp>/`) un `manifest.json` con la topología de buckets/permisos y la copia íntegra de todos los objetos S3 vía `kubectl port-forward`.

![Modal de backup local](images/backup.png)

### 10. Panel de agentes y labels (`l`)
Inspecciona todos los agentes del clúster k3s y sus labels, resaltando el `LABEL ID` del clúster seleccionado (con `(s)` para mostrar u ocultar labels de sistema).

![Panel de agentes y labels](images/labels.png)

### 11. Eliminación segura (`x`)
Advierte sobre el borrado permanente, ofrece ejecutar un backup local previo antes de destruir datos, exige escribir el nombre exacto del clúster y limpia `StatefulSets`, `Services`, `ConfigMap`, `Secret`, `PVCs` y labels `tsure.io/k3g-<id>` en nodos y namespace.

![Modal de eliminación segura de clúster](images/delete-cluster.png)

---

## Contrato de labels y anotaciones (`tsure.io/*`)

Regla de oro del ecosistema: **cada herramienta es dueña exclusiva de sus labels y nunca sobrescribe los de otra.**

| Recurso | Label / Annotation | Propósito |
| :--- | :--- | :--- |
| `StatefulSet`, `Pod`, `Service`, `ConfigMap`, `Secret`, `PVC` | `tsure.io/k3g: "true"`, `tsure.io/k3g-cluster: "<nombre>"`, `tsure.io/k3g-id: "<id>"` | Identifica todos los recursos pertenecientes a un clúster Garage gestionado por `k3g`. |
| `Node` (agentes destino) | `tsure.io/k3g-<id>: "true"` | Etiqueta única (6 chars hex) que amarra cada miembro del clúster a sus agentes mediante `nodeAffinity`. |
| `Namespace` | `tsure.io/k3g-<id>: "true"` | Marca de uso compatible con `k3access` (se omite en `default` y sistema) para proteger el namespace mientras el clúster exista. |
| `ConfigMap` (`garage-<nombre>-config`) | `tsure.io/k3g-rf`, `tsure.io/k3g-paused`, `tsure.io/k3g-data-size`, `tsure.io/k3g-meta-size`, `tsure.io/k3g-region` | Respaldo de metadatos del clúster que sobrevive incluso cuando el `Service` S3 se elimina en modo `Closed`. |
| `Namespace` (solo lectura) | `tsure.io/node-selector`, `scheduler.alpha.kubernetes.io/node-selector` | Afinidad definida en `k3access`; `k3g` la lee para restringir agentes elegibles sin modificarla. |

---

## Requisitos previos

- **`kubectl`** instalado en el `PATH` del equipo local.
- Archivo `~/.kube/config` (o variable `KUBECONFIG`) apuntando a tu clúster **k3s** con StorageClass `local-path` y permisos RBAC sobre workloads, almacenamiento, `exec`, `portforward` y `patch` en nodos/namespaces.
- **Node.js v20+** (para ejecutar desde código fuente o compilar TypeScript).

---

## Instalación y uso

### Instalación rápida (binario autocontenido, sin Node.js)

Los instaladores detectan automáticamente la última release en GitHub, verifican **SHA-256** (`SHA256SUMS.txt`) y actualizan si se vuelven a ejecutar.

**Linux (x64):**

```bash
curl -fsSL https://tsurematsu.github.io/k3g/install.sh | bash
```

**Windows (x64 — PowerShell):**

```powershell
curl.exe -fsSL https://tsurematsu.github.io/k3g/install.ps1 -o "$env:TEMP\k3g-install.ps1"; powershell -ExecutionPolicy Bypass -File "$env:TEMP\k3g-install.ps1"
```

Una vez instalado:

```bash
# Validación Pre-Flight + listado de clústeres sin abrir la TUI
k3g --check

# Abrir la TUI interactiva
k3g
```

### Desde código fuente (Node.js v20+)

```bash
# 1. Instalar dependencias
npm install

# 2. Validación Pre-Flight y listado de clústeres sin abrir la TUI
npm run dev -- --check

# 3. Abrir la TUI interactiva en desarrollo
npm run dev

# 4. Compilar TypeScript y ejecutar la versión compilada
npm run build
npm start
```

### Pruebas y empaquetado standalone (SEA)

```bash
# Chequeo estricto de tipos TypeScript
npm run typecheck

# Suite de pruebas unitarias (validación, kubectl, manifiestos, parsers Garage v2.1, SigV4, migraciones y backup)
npm test

# Generar ejecutables autocontenidos en build/ (k3g-linux-x64, k3g-win-x64.exe y SHA256SUMS.txt)
npm run build:sea:linux
npm run build:sea:win
npm run build:sea
```

---

## Atajos de teclado

### Dashboard principal

| Tecla | Acción |
| :---: | :--- |
| `↑` / `↓` | Seleccionar un clúster Garage de la tabla en vivo |
| `n` | Crear un nuevo clúster Garage (wizard de 7 pasos con rollback) |
| `Enter` | Inspeccionar pods, agentes, zonas, IPs y URLs del clúster seleccionado |
| `r` | Reconfigurar (cambiar réplicas/RF, mover de agente o cambiar tamaño) |
| `a` | Abrir Acceso (claves/permisos, exposición, `.env` y datos de conexión por bucket) |
| `k` | Administrar Buckets (crear, permisos, copiar ruta S3, eliminar o forzar borrado) |
| `b` | Ejecutar Backup local (descarga `manifest.json` + objetos S3 a `./backups/`) |
| `p` | Pausar (escalar a 0) o Reanudar el clúster conservando datos y configuración |
| `l` | Ver panel de agentes k3s y labels (`(s)` alterna labels de sistema) |
| `x` | Eliminar clúster (con backup previo opcional, confirmación por nombre y limpieza total) |
| `u` | Refrescar manualmente (además del refresco automático cada 5 s) |
| `Q` / `Esc` | Salir y restaurar la pantalla de la terminal |

### Ergonomía en selectores y permisos

- **Exposición (`a` → Exposición):** `←`/`→` cambian el borrador entre `[Closed]`, `[Privado]` y `[NodePort-Local]`; **`Enter` únicamente aplica el cambio**.
- **Permisos (`r`/`w`/`o`):** las teclas `r`, `w` y `o` marcan cambios locales (`* pendiente`); **`Enter` aplica todos los cambios pendientes** y `Esc` los descarta.

---

## Conexión desde clientes S3 externos

Para conectar aplicaciones o herramientas externas (SDKs AWS S3, `boto3`, **Rclone / Rclone UI**, **`stu`**, MinIO Client) contra un clúster expuesto en `NodePort-Local` o `Privado`:

1. Abre **`(a)` Acceso → Exposición → Credenciales**, elige el bucket y pulsa **`Enter`**.
2. Copia cada valor o exporta el archivo **`.env`**:
   - **Endpoint:** `http://<IP-NODO>:<NODEPORT>` *(o DNS interno dentro de k3s)*
   - **Bucket:** `<nombre-del-bucket>`
   - **Región:** `garage`
   - **Force Path Style:** `true`
   - **Access Key ID** y **Secret Access Key** de una clave autorizada en ese bucket

Ejemplo rápido con `stu`:

```bash
AWS_ACCESS_KEY_ID=<ACCESS_KEY_ID> \
AWS_SECRET_ACCESS_KEY=<SECRET_ACCESS_KEY> \
stu -e http://<IP-NODO>:<NODEPORT> -r garage --path-style always -b <BUCKET>
```

---

## Estructura del proyecto

```text
k3g/
├── docs/
│   ├── install.sh                       # Instalador/actualizador Linux x64 publicado en GitHub Pages
│   └── install.ps1                      # Instalador/actualizador Windows x64 publicado en GitHub Pages
├── images/                              # Logo y capturas de pantalla referenciadas en este README
├── scripts/
│   ├── build-sea.mjs                    # Empaquetado binario standalone (esbuild + node --build-sea + SHA256SUMS)
│   ├── install.sh                       # Instalador/actualizador Linux x64 con verificación SHA-256
│   └── install.ps1                      # Instalador/actualizador Windows x64 con verificación SHA-256
├── src/
│   ├── index.tsx                        # Pantalla alterna + flags --check y --help
│   ├── App.tsx                          # Orquestador PreFlight -> Dashboard
│   ├── types/k8s.ts                     # Tipos de clústeres, pods, exposición, buckets, keys y progreso
│   ├── utils/validation.ts              # Constantes tsure.io/k3g-*, validación DNS-1123/buckets/keys/tamaños
│   ├── services/
│   │   ├── kubectl.ts                   # Wrapper seguro spawn('kubectl', args, { shell: false }) + stdin
│   │   ├── nodes.ts                     # Lectura de nodos/agentes, namespaces de k3access y labels tsure.io/k3g-*
│   │   ├── preflight.ts                 # Validación inicial de kubectl, contexto, agentes Ready y RBAC
│   │   ├── clipboard.ts                 # Portapapeles multiplataforma (Wayland/X11/macOS/Windows + OSC52)
│   │   ├── manifests.ts                 # Generación de Secret, ConfigMap, Services y StatefulSets por réplica
│   │   ├── garageCli.ts                 # Wrapper /garage vía kubectl exec y parsers de layout/status/workers
│   │   ├── clusters.ts                  # Listar, crear con rollback, pausar/reanudar y eliminar clústeres
│   │   ├── access.ts                    # CRUD buckets/keys (Garage v2.1), permisos, forceDeleteBucket, exposición y .env
│   │   ├── s3Client.ts                  # Cliente S3 AWS SigV4 puro en Node.js + kubectl port-forward
│   │   ├── reconfigure.ts               # Cambio de agente (método A), cambio de RF/réplicas y cambio de tamaño
│   │   └── backup.ts                    # Arquitectura extensible BACKUP_PROVIDERS + backup local a ./backups/
│   └── components/                      # Header, FooterBar, PreFlight, Dashboard y todos los modales TUI
└── tests/
    ├── validation.test.ts               # Validación DNS-1123, buckets, keys, tamaños y elegibilidad de agentes
    ├── preflight-and-kubectl.test.ts    # Wrapper kubectl, Pre-Flight y lectura de nodos/namespaces
    ├── manifests-and-clusters.test.ts   # Manifiestos por réplica, parsers garageCli y ciclo de vida de clústeres
    ├── access-and-s3.test.ts            # Parsers Garage v2.1, .env, SigV4, XML multipart y modos de exposición
    └── reconfigure-and-backup.test.ts   # Traslado entre agentes, cambio de tamaño y backup local seguro
```
