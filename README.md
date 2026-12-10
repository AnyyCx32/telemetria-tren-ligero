# Receptor TCP — Tren Ligero (servicio independiente)
Esta rama contiene **únicamente** la aplicación HTTPS de monitoreo para la pasarela TCP.
La plataforma original IPN/ThingSpeak vive en la rama `main` y se publica
en el servicio Render `telemetria-tren-ligero`.

## Arquitectura
Pico + SIM7600 → LTE/TCP → pasarela TCP pública (requiere otro proveedor) → HTTPS
→ **este servicio Render** → /tcp.html.

El servicio web de Render **no recibe TCP arbitrario de forma pública**.

## Configuración
- `INGESTA_TOKEN_SHA256`: huella SHA-256 hexadecimal de un token privado que
  comparte la pasarela. No hay credenciales por omisión. Nunca subir el token a GitHub.
- `DATABASE_URL`: PostgreSQL persistente recomendado. Sin esa variable usa
  SQLite local, **efímero en Render Free**. No guardar datos definitivos ahí.
- `PORT`: asignado por Render.
- `npm install` y `npm start`.

## Rutas
- `/` y `/tcp.html`: interfaz TCP independiente.
- `/api/v2/salud`: estado del almacenamiento.
- `/api/v2/ingesta`: endpoint autenticado con Bearer token.
- `/api/v2/mediciones`, `/api/v2/estado`, `/api/v2/corridas`, `/api/v2/metricas`.

**No incluye ni altera las rutas de ThingSpeak.**
La pasarela TCP y simulador que Claude desarrolló permanecen en los archivos locales
del sprint; no se encuentran en esta rama. Hasta alojar la pasarela, la UI puede
mostrar estado sin registros.
